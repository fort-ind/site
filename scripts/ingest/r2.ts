import { AwsClient } from 'aws4fetch';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { contentHeaders } from '../lib/http.ts';
import { existsSync, readFileSync, readdirSync, appendFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { SNAPSHOT_RULES, fromGitHub, fromSnapshot, localPath } from '../normalize-games/mirror.ts';
import { ROOT, type Tx, gameSlug, loadSiteData, type SiteData } from './site-data.ts';
import { ownOriginUrl } from '../game-origin/lib.ts';

export const TEST_PREFIX = '_test/';
export const CACHE_CONTROL = 'public, max-age=3600';

const encodeKey = (key: string) => key.split('/').map(encodeURIComponent).join('/');
const md5 = (body: Buffer) => createHash('md5').update(body).digest('hex');

export class R2 {
  private client: AwsClient;
  private base: string;
  readonly bucket: string;

  constructor(env: R2Env) {
    this.client = new AwsClient({
      accessKeyId: env.accessKeyId,
      secretAccessKey: env.secretAccessKey,
      service: 's3',
      region: 'auto',
      retries: 3,
    });
    this.base = `https://${env.accountId}.r2.cloudflarestorage.com/${env.bucket}`;
    this.bucket = env.bucket;
  }

  private url(key: string) {
    if (!key || key.startsWith('/') || key.split('/').some((p) => p === '..' || p === '.'))
      throw new Error(`refusing an unsafe R2 key: ${key}`);
    return `${this.base}/${encodeKey(key)}`;
  }

  async head(key: string): Promise<{ etag: string; size: number } | null> {
    const res = await this.client.fetch(this.url(key), { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`R2 HEAD ${key}: HTTP ${res.status}`);
    return {
      etag: (res.headers.get('etag') ?? '').replace(/^W\//, '').replace(/"/g, ''),
      size: Number(res.headers.get('content-length')),
    };
  }

  async get(key: string): Promise<Buffer | null> {
    const res = await this.client.fetch(this.url(key), { method: 'GET' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`R2 GET ${key}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async put(key: string, body: Buffer): Promise<{ key: string; bytes: number; verified: boolean }> {
    if (!key.includes('/')) throw new Error(`refusing to upload at the bucket root: ${key}`);
    if (/(^|\/)(sw|service-worker)\.js$/i.test(key)) throw new Error(`refusing to upload a service worker: ${key}`);
    const { contentType, contentEncoding } = contentHeaders(key);
    const headers: Record<string, string> = { 'Content-Type': contentType, 'Cache-Control': CACHE_CONTROL };
    if (contentEncoding) headers['Content-Encoding'] = contentEncoding;
    const res = await this.client.fetch(this.url(key), { method: 'PUT', headers, body: new Uint8Array(body) });
    if (!res.ok) throw new Error(`R2 PUT ${key}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const stored = await this.head(key);
    return { key, bytes: body.length, verified: !!stored && stored.etag === md5(body) && stored.size === body.length };
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | null = null;
    do {
      const q = new URLSearchParams({ 'list-type': '2', prefix });
      if (token) q.set('continuation-token', token);
      const res = await this.client.fetch(`${this.base}?${q}`, { method: 'GET' });
      if (!res.ok) throw new Error(`R2 LIST ${prefix}: HTTP ${res.status}`);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) keys.push(decodeXml(m[1]));
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? decodeXml(xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] ?? '') || null
        : null;
    } while (token);
    return keys;
  }

  async deleteTestKeys(): Promise<number> {
    const keys = await this.list(TEST_PREFIX);
    for (const key of keys) {
      if (!key.startsWith(TEST_PREFIX)) throw new Error(`refusing to delete ${key}: not under ${TEST_PREFIX}`);
      const res = await this.client.fetch(this.url(key), { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw new Error(`R2 DELETE ${key}: HTTP ${res.status}`);
    }
    return keys.length;
  }
}

function decodeXml(s: string) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function r2FromEnv(): R2 {
  const { env, missing } = loadR2Env();
  if (!env) throw new Error(`R2 credentials missing: ${missing.join(', ')} (put them in .dev.vars or the environment)`);
  return new R2(env);
}

export type R2Env = { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string };

const KEYS = {
  accountId: 'R2_ACCOUNT_ID',
  accessKeyId: 'R2_ACCESS_KEY_ID',
  secretAccessKey: 'R2_SECRET_ACCESS_KEY',
  bucket: 'R2_BUCKET',
} as const;

function devVars(): Record<string, string> {
  const file = path.join(process.cwd(), '.dev.vars');
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

export function loadR2Env(): { env: R2Env | null; missing: string[] } {
  const file = devVars();
  const get = (name: string) => process.env[name]?.trim() || file[name]?.trim() || '';
  const values = Object.fromEntries(Object.entries(KEYS).map(([k, name]) => [k, get(name)])) as R2Env;
  const missing = Object.entries(KEYS)
    .filter(([k]) => !values[k as keyof R2Env])
    .map(([, name]) => name);
  return { env: missing.length ? null : values, missing };
}

export const STAGING = path.join(ROOT, 'games-upload');
export const RESERVED = new Set(['_mirror', '_test', 'pages', 'tools', 'apps', 'emulators']);

export type Uploaded = { key: string; bytes: number; verified: boolean; skipped?: boolean };

export function walkFiles(dir: string, base = dir, out: string[] = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(abs, base, out);
    else out.push(path.relative(base, abs).replace(/\\/g, '/'));
  }
  return out;
}

export function manifestFile(slug: string) {
  return path.join(STAGING, `${slug}.mirror.json`);
}

export function stageGame(tx: Tx, slug: string, html: string, files: Map<string, Buffer>, mirrorKeys: string[]) {
  const dir = path.join(STAGING, slug);
  if (existsSync(dir)) for (const rel of walkFiles(dir)) tx.remove(path.join(dir, rel));
  tx.remove(manifestFile(slug));
  const staged = [`${slug}/index.html`];
  tx.write(path.join(dir, 'index.html'), html);
  for (const [rel, body] of files) {
    tx.write(path.join(dir, ...rel.split('/')), body);
    staged.push(`${slug}/${rel}`);
  }
  if (mirrorKeys.length) tx.writeJson(manifestFile(slug), { mirror: [...mirrorKeys].sort() });
  return staged;
}

const GH_KEY = /^_mirror\/gh\/([^/]+)\/([^/@]+)@([0-9a-f]{40})\/(.+)$/;

export function checkMirrorKey(key: string) {
  if (key.split('/').some((p) => p === '..' || p === '.' || p === ''))
    throw new Error(`not a valid mirror file: ${key}`);
  if (!GH_KEY.test(key) && !SNAPSHOT_RULES.some((x) => key.startsWith(`${x.to}/`)))
    throw new Error(`unknown mirror file ${key}`);
}

async function mirrorBytes(key: string): Promise<Buffer> {
  const gh = key.match(GH_KEY);
  if (gh) {
    const local = localPath(`_mirror/gh/${gh[1]}/${gh[2]}@${gh[3]}`, gh[4]);
    if (existsSync(local)) return readFileSync(local);
    const r = await fromGitHub(gh[1], gh[2], gh[3], gh[4]);
    if (!r.body) throw new Error(`can't download ${key} from GitHub (HTTP ${r.status})`);
    return r.body;
  }
  const rule = SNAPSHOT_RULES.find((x) => key.startsWith(`${x.to}/`));
  if (rule) {
    const rel = key.slice(rule.to.length + 1);
    const local = localPath(rule.to, rel);
    if (existsSync(local)) return readFileSync(local);
    const r = await fromSnapshot(rule, rel);
    if (!r.body) throw new Error(`can't download ${key} from ${rule.from} (HTTP ${r.status})`);
    return r.body;
  }
  throw new Error(`unknown mirror file ${key}`);
}

export async function uploadMirror(r2: R2, prefix: string, key: string): Promise<Uploaded> {
  checkMirrorKey(key);
  const target = `${prefix}${key}`;
  const there = await r2.head(target);
  if (there) return { key: target, bytes: there.size, verified: true, skipped: true };
  return r2.put(target, await mirrorBytes(key));
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function checkSlug(slug: string, data: SiteData) {
  if (!SLUG.test(slug) || RESERVED.has(slug)) throw new Error(`"${slug}" is not a game folder name`);
  const game = data.games.find((g) => gameSlug(g) === slug);
  if (!game) throw new Error(`no game in src/content/games has the slug "${slug}"`);
  if (game.data.embed.type !== 'hosted')
    throw new Error(`${slug} is not a hosted game >:( (embed type "${game.data.embed.type}")`);
  const playUrl = data.site.playUrl;
  const own = data.ownOrigin.games[slug];
  const allowed = [`${playUrl}/${slug}/index.html`];
  if (own && (!own.prefix || own.prefix === `${slug}/`)) allowed.push(ownOriginUrl(playUrl, slug));
  if (!allowed.includes(game.data.embed.src))
    throw new Error(`${slug}'s game file points at ${game.data.embed.src}, not at its own ${slug}/ folder`);
}

async function uploadOne(r2: R2, prefix: string, slug: string): Promise<Uploaded[]> {
  const dir = path.join(STAGING, slug);
  const files = walkFiles(dir);
  if (!files.includes('index.html')) throw new Error(`games-upload/${slug}/ has no index.html`);
  const manifest = manifestFile(slug);
  let keys: string[] = [];
  if (existsSync(manifest)) {
    const list = (JSON.parse(readFileSync(manifest, 'utf8')) as { mirror?: unknown }).mirror;
    if (!Array.isArray(list) || list.some((k) => typeof k !== 'string'))
      throw new Error(`${path.basename(manifest)} must be { "mirror": ["_mirror/…", …] }`);
    keys = list as string[];
    keys.forEach(checkMirrorKey);
  }
  const done: Uploaded[] = [];
  for (const rel of files)
    done.push(await r2.put(`${prefix}${slug}/${rel}`, readFileSync(path.join(dir, ...rel.split('/')))));
  for (const key of keys) done.push(await uploadMirror(r2, prefix, key));
  const bad = done.find((u) => !u.verified);
  if (bad) throw new Error(`the uploaded copy of ${bad.key} doesn't match`);
  return done;
}

async function uploadStaged(args: string[]) {
  const bad = args.filter((a) => !a.startsWith('--r2-prefix='));
  if (bad.length) throw new Error(`unknown option ${bad[0]} (only --r2-prefix=${TEST_PREFIX}… for tests)`);
  const prefix = args.find((a) => a.startsWith('--r2-prefix='))?.slice('--r2-prefix='.length) ?? '';
  if (prefix && !prefix.startsWith(TEST_PREFIX)) throw new Error(`--r2-prefix must start with ${TEST_PREFIX}`);

  const entries = existsSync(STAGING) ? readdirSync(STAGING, { withFileTypes: true }) : [];
  const slugs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  const stray = entries.filter(
    (e) =>
      e.isFile() &&
      !/^readme\.md$/i.test(e.name) &&
      !(e.name.endsWith('.mirror.json') && slugs.includes(e.name.slice(0, -12))),
  );
  if (!slugs.length && !stray.length) {
    console.log('games-upload/ is empty: nothing to upload.');
    return;
  }
  const r2 = r2FromEnv();
  const data = await loadSiteData();
  const lines: string[] = [];
  const failed: string[] = stray.map((e) => `games-upload/${e.name}: doesn't belong to a game folder`);
  for (const slug of slugs) {
    try {
      checkSlug(slug, data);
      const done = await uploadOne(r2, prefix, slug);
      rmSync(path.join(STAGING, slug), { recursive: true, force: true });
      rmSync(manifestFile(slug), { force: true });
      const game = done.filter((u) => !u.key.startsWith(`${prefix}_mirror/`));
      const mirror = done.length - game.length;
      const already = done.filter((u) => u.skipped).length;
      lines.push(
        `- ${slug}: ${game.length} file(s) to ${prefix}${slug}/${mirror ? `, ${mirror - already} mirror file(s) to ${prefix}_mirror/${already ? ` (${already} were already there)` : ''}` : ''}`,
      );
    } catch (e) {
      failed.push(`games-upload/${slug}: ${(e as Error).message}`);
    }
  }
  if (existsSync(STAGING) && !readdirSync(STAGING).length) rmSync(STAGING, { recursive: true });
  const report = [
    ...(lines.length ? ['## Uploaded to R2', '', ...lines, ''] : []),
    ...(failed.length ? ['## Not uploaded (left in games-upload/)', '', ...failed.map((f) => `- ${f}`), ''] : []),
  ].join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n');
  if (failed.length) process.exitCode = 1;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'upload') return uploadStaged(rest);
  if (cmd !== 'list-test' && cmd !== 'clean-test') {
    console.log('Usage: tsx scripts/ingest/r2.ts upload [--r2-prefix=_test/…] | list-test | clean-test');
    return;
  }
  const r2 = r2FromEnv();
  if (cmd === 'list-test') {
    const keys = await r2.list(TEST_PREFIX);
    console.log(keys.length ? keys.join('\n') : `nothing under ${TEST_PREFIX}`);
  } else console.log(`deleted ${await r2.deleteTestKeys()} object(s) under ${TEST_PREFIX}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main().catch((e) => {
    console.error(String(e?.message ?? e));
    process.exit(1);
  });
