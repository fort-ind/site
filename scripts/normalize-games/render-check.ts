import { chromium, type Browser } from 'playwright';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ARCHIVE_DIR, ROOT, SCRAPE, flags, log, readJson, readJsonOr, sleep, writeJson } from '../lib/common.ts';
import { GPU_ARGS, newGameContext, renderInHarness } from '../lib/render.ts';
import { DECISIONS, applyFixE, removeApprovedScripts, scriptTags } from './transforms.ts';

const ERROR_HOOKS = `window.__errs = [];
window.addEventListener('error', function (e) { window.__errs.push(String((e && (e.message || (e.error && e.error.message))) || 'error')); });
window.addEventListener('unhandledrejection', function (e) { window.__errs.push('unhandled rejection: ' + String(e && e.reason && (e.reason.message || e.reason))); });`;
const SDK_WORDS = /\b(sdk|gdApi|SDK_|CrazyGames|CrazySDK|modloader)\b/i;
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

async function main() {
  const f = flags();
  const site = await readJson<any>(path.join(ROOT, 'src', 'data', 'site.json'));
  if (!f['fix-e'] && typeof f.pairs !== 'string')
    throw new Error(
      'Usage: pnpm games:render-check --fix-e [--only=slug,slug]  |  pnpm games:render-check "--pairs=<slug>=<archive file or .swf URL>;..."',
    );
  const browser = await chromium.launch({ headless: true, args: GPU_ARGS });
  if (f['fix-e']) await fixE(browser, site, typeof f.only === 'string' ? f.only.split(',') : null);
  if (typeof f.pairs === 'string') await candidates(browser, site, f.pairs);
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
