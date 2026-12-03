import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { CACHE, exists, sha1, sleep } from './common.ts';

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export class Limiter {
  private active = 0;
  private perHost = new Map<string, number>();
  private queue: (() => void)[] = [];
  constructor(
    private max = 8,
    private maxPerHost = 4,
  ) {}
  async run<T>(host: string, fn: () => Promise<T>): Promise<T> {
    while (this.active >= this.max || (this.perHost.get(host) ?? 0) >= this.maxPerHost) {
      await new Promise<void>((r) => this.queue.push(r));
    }
    this.active++;
    this.perHost.set(host, (this.perHost.get(host) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      this.active--;
      this.perHost.set(host, (this.perHost.get(host) ?? 1) - 1);
      const waiting = this.queue.splice(0);
      waiting.forEach((r) => r());
    }
  }
}

export const limiter = new Limiter(8, 4);

export type Probe = {
  url: string;
  ok: boolean;
  status: number | null;
  method: string;
  contentType?: string | null;
  contentLength?: number | null;
  finalUrl?: string;
  xFrameOptions?: string | null;
  csp?: string | null;
  reason?: string | null;
  error?: string;
  ms: number;
};

function hostOf(u: string) {
  try {
    return new URL(u).hostname;
  } catch {
    return 'invalid';
  }
}

async function timedFetch(url: string, init: RequestInit, ms: number) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, {
      ...init,
      signal: ctl.signal,
      redirect: 'follow',
      headers: { 'user-agent': BROWSER_UA, ...(init.headers ?? {}) },
    });
  } finally {
    clearTimeout(t);
  }
}

export async function probe(url: string, timeoutMs = 20000): Promise<Probe> {
  return limiter.run(hostOf(url), async () => {
    const t0 = Date.now();
    const pack = (r: Response, method: string): Probe => ({
      url,
      ok: r.status < 400,
      status: r.status,
      method,
      contentType: r.headers.get('content-type'),
      contentLength: r.headers.get('content-length')
        ? Number(r.headers.get('content-length'))
        : r.headers.get('content-range')
          ? Number(r.headers.get('content-range')!.split('/')[1]) || null
          : null,
      finalUrl: r.url,
      xFrameOptions: r.headers.get('x-frame-options'),
      csp: r.headers.get('content-security-policy'),
      ms: Date.now() - t0,
    });
    let lastErr = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await timedFetch(url, { method: 'HEAD' }, timeoutMs);
        if (r.status < 400) return pack(r, 'HEAD');
        await sleep(1500);
        const g = await timedFetch(url, { method: 'GET' }, timeoutMs);
        const p = pack(g, 'GET');
        if (g.status >= 400) {
          try {
            const reader = g.body?.getReader();
            const first = reader ? await reader.read() : null;
            p.reason = first?.value
              ? Buffer.from(first.value).toString('utf8').slice(0, 300).replace(/\s+/g, ' ').trim()
              : null;
            await reader?.cancel();
          } catch {}
        } else {
          try {
            await g.body?.cancel();
          } catch {}
        }
        return p;
      } catch (e) {
        lastErr = String((e as Error)?.cause ?? e).slice(0, 200);
        await sleep(1000);
      }
    }
    return { url, ok: false, status: null, method: 'HEAD', error: lastErr, ms: Date.now() - t0 };
  });
}

export async function getText(
  url: string,
  maxBytes = 12 * 1024 * 1024,
  timeoutMs = 60000,
): Promise<{ status: number | null; text: string | null; error?: string; truncated?: boolean }> {
  const dir = path.join(CACHE, 'http');
  const key = sha1(url);
  const metaFile = path.join(dir, key + '.json');
  const bodyFile = path.join(dir, key + '.body');
  if (await exists(metaFile)) {
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    const text = (await exists(bodyFile)) ? await readFile(bodyFile, 'utf8') : null;
    return { status: meta.status, text, error: meta.error, truncated: meta.truncated };
  }
  return limiter.run(hostOf(url), async () => {
    await mkdir(dir, { recursive: true });
    try {
      const r = await timedFetch(url, { method: 'GET' }, timeoutMs);
      const reader = r.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      let truncated = false;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > maxBytes) {
            truncated = true;
            await reader.cancel();
            break;
          }
          chunks.push(value);
        }
      }
      const text = Buffer.concat(chunks).toString('utf8');
      await writeFile(bodyFile, text, 'utf8');
      await writeFile(
        metaFile,
        JSON.stringify({ url, status: r.status, truncated, contentType: r.headers.get('content-type') }),
        'utf8',
      );
      return { status: r.status, text, truncated };
    } catch (e) {
      const error = String((e as Error)?.cause ?? e).slice(0, 200);
      await writeFile(metaFile, JSON.stringify({ url, status: null, error }), 'utf8');
      return { status: null, text: null, error };
    }
  });
}

export function lsRemote(
  repoUrl: string,
  timeoutMs = 30000,
): Promise<{ ok: boolean; refs: Record<string, string>; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['ls-remote', repoUrl],
      { timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return resolve({ ok: false, refs: {}, error: (stderr || String(err)).trim().slice(0, 300) });
        const refs: Record<string, string> = {};
        for (const line of stdout.split('\n')) {
          const [sha, ref] = line.trim().split(/\s+/);
          if (sha && ref) refs[ref] = sha;
        }
        resolve({ ok: true, refs });
      },
    );
  });
}
