import { chromium, type Browser } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ARCHIVE_DIR, ROOT, SCRAPE, flags, log, readJson, readJsonOr, sleep, writeJson } from '../lib/common.ts';
import { ERROR_HOOKS, GPU_ARGS, SDK_WORDS, newGameContext, renderInHarness } from '../lib/render.ts';
import { classify } from '../lib/wrapper.ts';
import { DECISIONS, applyFixE, removeApprovedScripts, scriptTags } from './transforms.ts';

const AD_HOSTS =
  /imasdk|doubleclick|googlesyndication|gamemonetize|crazygames|2mdn\.net|google-analytics|googletagmanager/;

async function render(browser: Browser, site: any, slug: string, html: string, shot: string, withErrors: boolean) {
  const ctx = await newGameContext(browser, withErrors ? ERROR_HOOKS : '');
  const gameUrl = `${site.playUrl}/${slug}/index.html`;
  await ctx.route(
    (u) => u.href === gameUrl,
    (r) => r.fulfill({ contentType: 'text/html', body: html }),
  );
  const consoleErrors: string[] = [];
  const failed: string[] = [];
  const requests: string[] = [];
  const { result, page } = await renderInHarness(ctx, {
    siteUrl: site.siteUrl,
    gameUrl,
    shot,
    longWait: /emu|EJS_|retro/i.test(html.slice(0, 20000)),
    onPage: (pg) => {
      pg.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 300)));
      pg.on('request', (r) => requests.push(r.url()));
      pg.on('requestfailed', (r) => failed.push(`${r.failure()?.errorText ?? 'failed'} ${r.url()}`));
      pg.on('response', (r) => r.status() >= 400 && failed.push(`${r.status()} ${r.url()}`));
    },
    interact: withErrors
      ? async (pg) => {
          const box = await (await pg.$('#f'))?.boundingBox();
          if (!box) return;
          await pg.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await sleep(1500);
          for (let i = 0; i < 5; i++) {
            await pg.keyboard.press('Space');
            await sleep(250);
          }
          await pg.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await sleep(6000);
        }
      : undefined,
  });
  const frameErrors: string[] = [];
  if (withErrors)
    for (const fr of page.frames())
      if (fr !== page.mainFrame())
        frameErrors.push(
          ...((await fr.evaluate(() => (window as any).__errs ?? []).catch(() => [])) as string[]).map((e) =>
            e.slice(0, 300),
          ),
        );
  await ctx.close();
  const errors = [...new Set([...frameErrors, ...consoleErrors])];
  const sdkErrors = errors.filter((e) => SDK_WORDS.test(e));
  return {
    ...result,
    ok: result.ok && sdkErrors.length === 0,
    sdkErrors,
    otherErrors: errors.filter((e) => !SDK_WORDS.test(e)).slice(0, 15),
    failedRequests: [...new Set(failed)].slice(0, 15),
    adRequests: [...new Set(requests.filter((u) => AD_HOSTS.test(u)).map((u) => new URL(u).host))],
  };
}

async function fixE(browser: Browser, site: any, only: string[] | null) {
  const out = path.join(SCRAPE, 'fix-e');
  await mkdir(out, { recursive: true });
  const plan = await readJson<any>(path.join(SCRAPE, 'hosting-plan.json'));
  const fixUrls = new Set(DECISIONS.fixE.scripts.map((s) => s.url));
  const prev = await readJsonOr<any>(path.join(SCRAPE, 'fix-e.json'), { results: [] });
  const results: any[] = only ? prev.results.filter((r: any) => !only.includes(r.slug)) : [];
  for (const item of plan.items) {
    if (only && !only.includes(item.slug)) continue;
    const file =
      item.source?.type === 'archive'
        ? path.join(ARCHIVE_DIR, item.source.file)
        : item.source?.type === 'embed-code'
          ? path.join(ROOT, item.source.file)
          : null;
    if (!file) continue;
    const html = await readFile(file, 'utf8');
    const urls = [
      ...new Set(
        scriptTags(html)
          .map((t) => t.url)
          .filter((u): u is string => !!u && fixUrls.has(u)),
      ),
    ];
    if (!urls.length) continue;
    const cleaned = removeApprovedScripts(html);
    const stubbed = applyFixE(cleaned.html);
    const withStub = await render(
      browser,
      site,
      item.slug,
      stubbed.html,
      path.join(out, `${item.slug}-stub.png`),
      true,
    );
    const withOriginal = await render(
      browser,
      site,
      item.slug,
      cleaned.html,
      path.join(out, `${item.slug}-original.png`),
      true,
    );
    const step = withStub.ok ? 1 : withOriginal.ok ? 2 : 3;
    const outcome =
      step === 1
        ? 'stub works: ship the stub (Fix E)'
        : step === 2
          ? 'stub breaks the game: keep the original script for this game only'
          : 'fails with the stub and with the original script: flag in TODO.md';
    results.push({
      slug: item.slug,
      path: item.path,
      source: item.source.type === 'archive' ? `archive ${item.source.file}` : item.source.file,
      scripts: urls,
      approvedRemovalsApplied: cleaned.changes.map((x) => x.url),
      fixEChanges: stubbed.changes,
      step,
      outcome,
      withStub,
      withOriginal,
    });
    log(`${item.slug}: step ${step} (${outcome})`);
  }
  await writeJson(path.join(SCRAPE, 'fix-e.json'), {
    generatedAt: new Date().toISOString(),
    decisions: DECISIONS.fixE,
    results,
  });
}

async function candidates(browser: Browser, site: any, spec: string) {
  const out = path.join(SCRAPE, 'candidates');
  await mkdir(out, { recursive: true });
  const pairs = spec.split(';').map((x) => x.split('='));
  const prev = await readJsonOr<any>(path.join(SCRAPE, 'candidates.json'), { results: [] });
  const results: any[] = prev.results.filter((r: any) => !pairs.some(([s, file]) => r.slug === s && r.file === file));
  for (const [slug, file] of pairs) {
    const html = /^https?:\/\/.+\.swf$/i.test(file)
      ? `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#000}ruffle-embed,embed{width:100%;height:100%}</style><script src="https://unpkg.com/@ruffle-rs/ruffle@0.8.0/ruffle.js"></script></head><body><embed src="${file}" type="application/x-shockwave-flash"></body></html>`
      : applyFixE(removeApprovedScripts(await readFile(path.join(ARCHIVE_DIR, file), 'utf8')).html).html;
    const shot = path.join(
      out,
      `${slug}--${path
        .basename(file)
        .replace(/\.html$/, '')
        .replace(/[^a-z0-9.-]+/gi, '_')}.png`,
    );
    const r = await render(browser, site, slug, html, shot, false);
    results.push({ slug, file, checkedAt: new Date().toISOString(), ...r });
    log(`${slug} ← ${file}: ${r.ok ? 'renders' : 'BLANK/ERROR'} colors=${r.colors} text="${r.frameText.slice(0, 60)}"`);
  }
  await writeJson(path.join(SCRAPE, 'candidates.json'), { generatedAt: new Date().toISOString(), results });
}

const PLAY_HOST = /^play(-[a-z0-9-]+)?\.fort1nd\.com$/i;
const LIVE_OUT = path.join(SCRAPE, 'render-live');
const LIVE_JSON = path.join(SCRAPE, 'render-live.json');

type LiveItem = { path: string; slug: string; target: string; origin: string };

type LiveResult = {
  slug: string;
  path: string;
  url: string;
  origin: 'shared' | 'own';
  kind: string;
  variant: string;
  status: 'pass' | 'fail' | 'blocked';
  ok: boolean;
  blank: boolean | null;
  colors: number | null;
  clicked: number;
  frameText: string;
  error: string | null;
  ruffle: { players: number; panic: string | null } | null;
  playErrors: string[];
  corsErrors: string[];
  otherErrors: string[];
  blockedBy: string[];
  waitMs: number | null;
  screenshot: string;
  retried?: boolean;
  checkedAt: string;
};

function liveWait(kind: string, pagePath: string): { longWait: boolean; waitMs?: number } {
  if (kind === 'port') return { longWait: true, waitMs: 180000 };
  if (kind === 'loader' || pagePath.startsWith('/games/minecraft/')) return { longWait: true, waitMs: 120000 };
  if (kind === 'emulated' || kind === 'unity') return { longWait: true };
  return { longWait: false };
}

async function waitForLoading(page: import('playwright').Page) {
  const until = Date.now() + 150000;
  while (Date.now() < until) {
    const texts = await Promise.all(
      page.frames().map((fr) => fr.evaluate(() => document.body?.innerText ?? '').catch(() => '')),
    );
    if (!texts.some((t) => /\b(down)?loading\b/i.test(t))) return;
    await sleep(3000);
  }
}

async function ruffleState(frames: import('playwright').Frame[]) {
  let players = 0;
  let panic: string | null = null;
  for (const fr of frames) {
    const r = await fr
      .evaluate(() => {
        const els = Array.from(document.querySelectorAll('ruffle-player, ruffle-embed, ruffle-object'));
        let text: string | null = null;
        for (const el of els) {
          const root = (el as HTMLElement).shadowRoot;
          if (!root) continue;
          const box = el.getBoundingClientRect();
          const onTop = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          if (onTop !== el) continue;
          const panel = root.querySelector('#panic, .panic');
          const shown = panel && (panel as HTMLElement).offsetParent !== null;
          const msg = (root.textContent ?? '').replace(/\s+/g, ' ');
          if (shown || /Ruffle (has encountered|failed)|An error occurred|couldn't load/i.test(msg))
            text = (shown ? (panel as HTMLElement).innerText : msg).trim().slice(0, 200);
        }
        return { players: els.length, text };
      })
      .catch(() => ({ players: 0, text: null }));
    players += r.players;
    panic ??= r.text;
  }
  return { players, panic };
}

async function liveOne(browser: Browser, site: any, item: LiveItem): Promise<LiveResult> {
  const own = item.origin !== 'shared';
  const url = own ? item.origin : `${site.playUrl}/${item.target}`;
  const built = path.join(SCRAPE, 'r2-upload', ...item.target.split('/'));
  const cl = classify(await readFile(built, 'utf8').catch(() => ''));
  const waits = liveWait(cl.kind, item.path);
  const ctx = await newGameContext(browser, ERROR_HOOKS);
  const playErrors = new Set<string>();
  const corsErrors = new Set<string>();
  const otherErrors = new Set<string>();
  const blockedBy = new Set<string>();
  const shot = path.join(LIVE_OUT, `${item.slug}.png`);
  const { result, page } = await renderInHarness(ctx, {
    siteUrl: site.siteUrl,
    gameUrl: url,
    shot,
    ...waits,
    interact: waitForLoading,
    onPage: (pg) => {
      pg.on('response', (r) => {
        const u = new URL(r.url());
        const mitigated = r.headers()['cf-mitigated'];
        if (mitigated) blockedBy.add(`${mitigated} ${r.status()} ${r.url()}`.slice(0, 300));
        if (r.status() >= 400 && !u.pathname.startsWith('/cdn-cgi/'))
          (PLAY_HOST.test(u.hostname) ? playErrors : otherErrors).add(`${r.status()} ${r.url()}`.slice(0, 300));
      });
      pg.on('requestfailed', (r) => {
        const u = new URL(r.url());
        const why = r.failure()?.errorText ?? 'failed';
        if (!PLAY_HOST.test(u.hostname)) return;
        if (/ERR_BLOCKED_BY_RESPONSE/.test(why)) blockedBy.add(`frame refused by a response header ${r.url()}`);
        else playErrors.add(`${why} ${r.url()}`.slice(0, 300));
      });
      pg.on('console', (m) => {
        if (/CORS|Access-Control-Allow-Origin/i.test(m.text())) corsErrors.add(m.text().slice(0, 300));
      });
    },
  });
  const frames = page.frames().filter((fr) => fr !== page.mainFrame());
  const ruffle = cl.kind === 'flash' ? await ruffleState(frames) : null;
  await ctx.close();
  const blocked = [...blockedBy].some((b) => {
    try {
      return PLAY_HOST.test(new URL(b.split(' ').pop()!).hostname);
    } catch {
      return false;
    }
  });
  const ok = result.ok && !ruffle?.panic;
  const status = blocked ? 'blocked' : ok ? 'pass' : 'fail';
  return {
    slug: item.slug,
    path: item.path,
    url,
    origin: own ? 'own' : 'shared',
    kind: cl.kind,
    variant: cl.variant,
    status,
    ok,
    blank: result.blank,
    colors: result.colors,
    clicked: result.clicked,
    frameText: result.frameText,
    error: result.error,
    ruffle,
    playErrors: [...playErrors].slice(0, 20),
    corsErrors: [...corsErrors].slice(0, 10),
    otherErrors: [...otherErrors].slice(0, 10),
    blockedBy: [...blockedBy].slice(0, 10),
    waitMs: waits.waitMs ?? (waits.longWait ? 45000 : null),
    screenshot: result.screenshot,
    checkedAt: new Date().toISOString(),
  };
}

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

type Review = Record<string, { status?: 'pass' | 'fail'; note: string }>;

async function liveReport(checked: LiveResult[]) {
  const review = await readJsonOr<Review>(path.join(SCRAPE, 'render-live-review.json'), {});
  const results = checked.map((r) => ({ ...r, status: review[r.slug]?.status ?? r.status }));
  const order = { blocked: 0, fail: 1, pass: 2 };
  const sorted = [...results].sort((a, b) => order[a.status] - order[b.status] || a.path.localeCompare(b.path));
  const counts = { pass: 0, fail: 0, blocked: 0 };
  for (const r of results) counts[r.status]++;
  const card = (r: LiveResult) => {
    const notes = [
      `${r.kind} / ${r.variant}${r.origin === 'own' ? ' / own origin' : ''}`,
      r.ruffle ? `ruffle players: ${r.ruffle.players}${r.ruffle.panic ? `, error: ${r.ruffle.panic}` : ''}` : '',
      review[r.slug] ? `looked at by hand: ${review[r.slug].note}` : '',
      r.blank ? 'blank frame' : '',
      r.error ?? '',
      r.frameText ? `text: ${r.frameText.slice(0, 120)}` : '',
      ...r.playErrors.slice(0, 4),
      ...r.corsErrors.slice(0, 2),
      ...(r.otherErrors ?? []).slice(0, 3),
      ...r.blockedBy.slice(0, 2),
    ].filter(Boolean);
    return `<figure class="${r.status}"><a href="${esc(path.basename(r.screenshot))}"><img loading="lazy" src="${esc(path.basename(r.screenshot))}" alt=""></a><figcaption><b>${r.status}</b> <a href="${esc(r.url)}">${esc(r.path)}</a><ul>${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></figcaption></figure>`;
  };
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>render check on the real play URLs</title>
<style>
body { font: 14px system-ui, sans-serif; margin: 16px; background: #111; color: #eee; }
main { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
figure { margin: 0; padding: 8px; border-radius: 8px; background: #222; border-left: 6px solid #3a3; }
figure.fail { border-color: #d33; }
figure.blocked { border-color: #e90; }
img { width: 100%; aspect-ratio: 1190 / 843; object-fit: cover; background: #000; }
ul { margin: 4px 0 0; padding-left: 18px; color: #bbb; word-break: break-all; }
a { color: #9cf; }
</style>
</head>
<body>
<h1>render check on the real play URLs</h1>
<p>${counts.pass} pass, ${counts.fail} fail, ${counts.blocked} blocked by zone rules. ${new Date().toISOString()}</p>
<main>
${sorted.map(card).join('\n')}
</main>
</body>
</html>
`;
  await writeFile(path.join(LIVE_OUT, 'report.html'), html, 'utf8');
  return counts;
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

async function live(
  browser: Browser,
  site: any,
  only: string[] | null,
  origin: string | null,
  jobs: number,
  resume: boolean,
) {
  await mkdir(LIVE_OUT, { recursive: true });
  const plan = await readJson<{ items: LiveItem[] }>(path.join(SCRAPE, 'hosting-plan.json'));
  const prev = await readJsonOr<{ startedAt?: string; results: LiveResult[] }>(LIVE_JSON, { results: [] });
  const startedAt = resume && prev.startedAt ? prev.startedAt : new Date().toISOString();
  const finished = new Set(prev.results.filter((r) => resume && r.checkedAt >= startedAt).map((r) => r.slug));
  const scope = plan.items.filter(
    (i) => (!only || only.includes(i.slug)) && (!origin || (origin === 'shared') === (i.origin === 'shared')),
  );
  const items = scope.filter((i) => !finished.has(i.slug));
  if (resume) log(`resuming the run of ${startedAt}: ${finished.size} page(s) already checked`);
  const fresh = new Map<string, LiveResult>();
  const merged = () => [...prev.results.filter((r) => !fresh.has(r.slug)), ...fresh.values()];
  let saving = Promise.resolve();
  const save = () =>
    (saving = saving.then(() =>
      writeJson(LIVE_JSON, { generatedAt: new Date().toISOString(), startedAt, results: merged() }),
    ));
  let done = scope.length - items.length;
  const total = scope.length;
  const run = async (item: LiveItem, retried = false) => {
    try {
      const r = await liveOne(browser, site, item);
      fresh.set(item.slug, retried ? { ...r, retried } : r);
      await save();
      const n = retried ? 'retry' : `${++done}/${total}`;
      const why = r.status === 'blocked' ? ` (${r.blockedBy[0]})` : '';
      log(`[${n}] ${r.status.padEnd(7)} ${item.path}${why}`);
    } catch (e) {
      log(`ERROR   ${item.path}: ${String(e).slice(0, 200)}`);
    }
  };
  log(`checking ${items.length} hosted page(s) on their real URLs, ${jobs} at a time`);
  await save();
  await pool(items, jobs, (item) => run(item));
  const again = scope.filter(
    (i) =>
      (fresh.get(i.slug) ?? (finished.has(i.slug) ? prev.results.find((r) => r.slug === i.slug) : null))?.status ===
      'fail',
  );
  if (again.length > Math.max(10, total / 4))
    log(`${again.length} of ${total} failed: that looks systematic, so no one-at-a-time retries`);
  else if (jobs > 1 && again.length) {
    log(`retrying ${again.length} non-passing page(s) one at a time`);
    for (const item of again) await run(item, true);
  }
  await save();
  const results = merged();
  const c = await liveReport(results);
  log(`${c.pass} pass, ${c.fail} fail, ${c.blocked} blocked; report scrape/render-live/report.html`);
}

async function main() {
  const f = flags();
  const site = await readJson<any>(path.join(ROOT, 'src', 'data', 'site.json'));
  if (!f['fix-e'] && typeof f.pairs !== 'string' && !f.live)
    throw new Error(
      'Usage: pnpm tsx scripts/normalize-games/render-check.ts --fix-e [--only=slug,slug]  |  --live [--only=slug,slug] [--origin=shared|own] [--jobs=3] [--resume]  |  pnpm tsx scripts/normalize-games/render-check.ts "--pairs=<slug>=<archive file or .swf URL>;..."',
    );
  const browser = await chromium.launch({ headless: true, args: GPU_ARGS });
  if (f['fix-e']) await fixE(browser, site, typeof f.only === 'string' ? f.only.split(',') : null);
  if (typeof f.pairs === 'string') await candidates(browser, site, f.pairs);
  if (f.live)
    await live(
      browser,
      site,
      typeof f.only === 'string' ? f.only.split(',') : null,
      typeof f.origin === 'string' ? f.origin : null,
      Number(f.jobs ?? 3) || 3,
      !!f.resume,
    );
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
