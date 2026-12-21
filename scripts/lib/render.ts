import type { Browser, BrowserContext, Frame, Page } from 'playwright';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, sleep } from './common.ts';
import { BROWSER_UA } from './http.ts';

export const ERROR_HOOKS = `window.__errs = [];
window.addEventListener('error', function (e) { window.__errs.push(String((e && (e.message || (e.error && e.error.message))) || 'error')); });
window.addEventListener('unhandledrejection', function (e) { window.__errs.push('unhandled rejection: ' + String(e && e.reason && (e.reason.message || e.reason))); });`;
export const SDK_WORDS = /\b(sdk|gdApi|SDK_|CrazyGames|CrazySDK|modloader)\b/i;

export async function newGameContext(browser: Browser, initScript = ''): Promise<BrowserContext> {
  const ctx = await browser.newContext({ userAgent: BROWSER_UA, viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript('if (!globalThis.__name) globalThis.__name = (t) => t;\n' + initScript);
  return ctx;
}

const SETTLE_MS = 9000;
const AFTER_CLICK_MS = 12000;
const LONG_WAIT_MS = 45000;

export function usualRenderSeconds(opts: { longWait?: boolean; waitMs?: number }): number {
  return (SETTLE_MS + (opts.waitMs ?? (opts.longWait ? LONG_WAIT_MS : AFTER_CLICK_MS))) / 1000;
}

export type HarnessResult = {
  ok: boolean;
  error: string | null;
  clicked: number;
  colors: number | null;
  dominant: number | null;
  blank: boolean | null;
  frameText: string;
  screenshot: string;
};

export async function renderInHarness(
  ctx: BrowserContext,
  opts: {
    siteUrl: string;
    gameUrl: string;
    shot: string;
    longWait?: boolean;
    waitMs?: number;
    onPage?: (page: Page) => void;
    interact?: (page: Page) => Promise<void>;
  },
): Promise<{ result: HarnessResult; page: Page }> {
  const harness = `${opts.siteUrl}/__render`;
  await ctx.route(
    (u) => u.href === harness,
    (r) =>
      r.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><body style="margin:0"><iframe id="f" src="${opts.gameUrl}" style="border:0;width:1190px;height:843px" allow="fullscreen; autoplay; gamepad; pointer-lock"></iframe></body>`,
      }),
  );
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  opts.onPage?.(page);
  let error: string | null = null;
  await page.goto(harness, { waitUntil: 'load', timeout: 90000 }).catch((e) => (error = String(e).slice(0, 200)));
  await sleep(SETTLE_MS);
  const playAll = async () => {
    let n = 0;
    for (const f of page.frames()) if (f !== page.mainFrame()) n += (await clickPlay(f).catch(() => [])).length;
    return n;
  };
  const clicked = await playAll();
  const wait = opts.waitMs ?? (opts.longWait ? LONG_WAIT_MS : null);
  await sleep(wait ?? (clicked ? AFTER_CLICK_MS : 6000));
  if (opts.interact) await opts.interact(page);
  const el = await page.$('#f');
  const grab = async () => {
    const png = el ? await el.screenshot({ timeout: 30000 }).catch(() => null) : null;
    if (png) await writeFile(opts.shot, png);
    return png ? imageStats(page, png).catch(() => null) : null;
  };
  let stats = await grab();
  if (!stats || stats.blank) {
    await playAll();
    await sleep(wait ?? 30000);
    stats = await grab();
  }
  const frameText = (
    await Promise.all(
      page
        .frames()
        .filter((f) => f !== page.mainFrame())
        .map((f) => f.evaluate(() => document.body?.innerText?.slice(0, 200) ?? '').catch(() => '')),
    )
  )
    .join(' | ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  const failedText = /error loading game|failed to (download|load)/i.test(frameText);
  return {
    page,
    result: {
      ok: !error && !!stats && !stats.blank && !failedText,
      error,
      clicked,
      colors: stats?.colors ?? null,
      dominant: stats?.dominant ?? null,
      blank: stats?.blank ?? null,
      frameText,
      screenshot: path.relative(ROOT, opts.shot).replace(/\\/g, '/'),
    },
  };
}

export const GPU_ARGS = [
  '--mute-audio',
  '--enable-gpu',
  ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : ['--enable-unsafe-swiftshader']),
  '--ignore-gpu-blocklist',
  '--autoplay-policy=no-user-gesture-required',
];

export async function imageStats(
  page: Page,
  png: Buffer,
): Promise<{ colors: number; dominant: number; blank: boolean }> {
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    const c = document.createElement('canvas');
    const w = Math.min(img.width, 400);
    const h = Math.min(img.height, 300);
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(img, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const counts = new Map<number, number>();
    let total = 0;
    for (let i = 0; i < d.length; i += 16) {
      const k = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      counts.set(k, (counts.get(k) ?? 0) + 1);
      total++;
    }
    const dominant = Math.max(...counts.values()) / Math.max(1, total);
    return {
      colors: counts.size,
      dominant: Math.round(dominant * 1000) / 1000,
      blank: counts.size <= 2 || (dominant >= 0.99 && counts.size < 30),
    };
  }, png.toString('base64'));
}

export async function clickPlay(frame: Frame): Promise<string[]> {
  const clicked: string[] = [];
  const frames = [frame, ...frame.childFrames(), ...frame.childFrames().flatMap((c) => c.childFrames())];
  for (const f of frames) {
    for (const loc of [
      f.getByRole('button', { name: /^\s*(play|start|boot|run|click to play|start game|launch|play game)\b/i }).first(),
      f.getByText(/^\s*(play|start|click to play|press to start|play game)\s*$/i).first(),
      f.locator('#play, .play, #start, .start-button, #playButton, #load, .ejs_start_button').first(),
    ]) {
      try {
        if (await loc.isVisible({ timeout: 500 })) {
          await loc.click({ timeout: 3000 });
          clicked.push(f.url());
          break;
        }
      } catch {}
    }
  }
  return clicked;
}
