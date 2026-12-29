import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { probe, typeOf } from '../lib/http.ts';
import {
  ERROR_HOOKS,
  GPU_ARGS,
  SDK_WORDS,
  newGameContext,
  renderInHarness,
  usualRenderSeconds,
} from '../lib/render.ts';
import { mirrorRoutes, newMirrorLog, type MirrorLog } from '../normalize-games/mirror.ts';
import { rewriteMirrors } from '../normalize-games/transforms.ts';

let browser: Promise<Browser> | null = null;

function getBrowser() {
  browser ??= chromium.launch({ headless: true, args: GPU_ARGS }).catch((e: Error) => {
    if (!/Executable doesn't exist/.test(e.message)) throw e;
    throw new Error('the render check needs its browser: run "pnpm exec playwright install chromium", then try again');
  });
  return browser;
}

export async function closeBrowser() {
  const open = await browser?.catch(() => null);
  browser = null;
  await open?.close();
}

export type RenderOutcome = {
  ok: boolean;
  blank: boolean | null;
  clicked: number;
  error: string | null;
  frameText: string;
  sdkErrors: string[];
  screenshot: string;
  mirror: MirrorLog;
};

function waitTimes(kind: string): { longWait: boolean; waitMs?: number } {
  if (kind === 'port') return { longWait: true, waitMs: 85000 };
  if (kind === 'loader') return { longWait: true, waitMs: 60000 };
  if (kind === 'emulated' || kind === 'unity') return { longWait: true };
  return { longWait: false };
}

export const renderSeconds = (kind: string) => usualRenderSeconds(waitTimes(kind));

const withoutQuery = (url: string) => url.split(/[?#]/)[0];

export async function renderHosted(opts: {
  siteUrl: string;
  playUrl: string;
  gameUrl: string;
  html: string;
  files: Map<string, Buffer>;
  kind: string;
  shot: string;
  extraPins: Record<string, string>;
}): Promise<RenderOutcome> {
  await mkdir(path.dirname(opts.shot), { recursive: true });
  const ctx = await newGameContext(await getBrowser(), ERROR_HOOKS);
  await ctx.route(
    (u) => withoutQuery(u.href) === opts.gameUrl,
    (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: opts.html }),
  );
  const gameFolder = opts.gameUrl.replace(/[^/]*$/, '');
  const fileOf = (url: string) => decodeURIComponent(withoutQuery(url).slice(gameFolder.length));
  if (opts.files.size)
    await ctx.route(
      (u) => u.href.startsWith(gameFolder) && opts.files.has(fileOf(u.href)),
      (r) => {
        const rel = fileOf(r.request().url());
        return r.fulfill({ status: 200, contentType: typeOf(rel), body: opts.files.get(rel) });
      },
    );
  const mirror = newMirrorLog();
  await mirrorRoutes(ctx, {
    playUrls: [...new Set([opts.playUrl, new URL(opts.gameUrl).origin])],
    rewrite: (t) => rewriteMirrors(t, opts.playUrl, opts.extraPins).text,
    log: mirror,
  });
  const consoleErrors: string[] = [];
  const { result, page } = await renderInHarness(ctx, {
    siteUrl: opts.siteUrl,
    gameUrl: opts.gameUrl,
    shot: opts.shot,
    ...waitTimes(opts.kind),
    onPage: (pg) => pg.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 300))),
  });
  const frameErrors: string[] = [];
  for (const frame of page.frames())
    if (frame !== page.mainFrame())
      frameErrors.push(...((await frame.evaluate(() => (window as any).__errs ?? []).catch(() => [])) as string[]));
  await ctx.close();
  const sdkErrors = [...new Set([...frameErrors, ...consoleErrors])].filter((e) => SDK_WORDS.test(e)).slice(0, 10);
  return {
    ok: result.ok && sdkErrors.length === 0,
    blank: result.blank,
    clicked: result.clicked,
    error: result.error,
    frameText: result.frameText,
    sdkErrors,
    screenshot: result.screenshot,
    mirror,
  };
}

export async function checkUrl(url: string): Promise<{ ok: boolean | null; detail: string }> {
  const p = await probe(url);
  if (p.ok) return { ok: true, detail: `responds (HTTP ${p.status})` };
  if (/^https?:\/\/([\w-]+\.)?codepen\.io\//i.test(url) && (p.status === 403 || /just a moment/i.test(p.reason ?? '')))
    return { ok: null, detail: "couldn't verify: CodePen blocks automated checks so we cant do anything there grr" };
  return { ok: false, detail: p.status ? `HTTP ${p.status}` : (p.error ?? 'no response') };
}
