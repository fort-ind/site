import { chromium, type Route } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ARCHIVE_DIR, ROOT, SCRAPE, exists, flags, log, readJson, readJsonOr, writeJson } from '../lib/common.ts';
import { BROWSER_UA, lsRemote } from '../lib/http.ts';
import { GPU_ARGS, newGameContext, renderInHarness } from '../lib/render.ts';
import {
  BLOCKED_JSDELIVR_USERS,
  applyFixE,
  blockedGhRefs,
  removeApprovedScripts,
  rewriteForMirror,
  rewriteSnapshots,
  snapshotRuleRe,
  type SnapshotRule,
} from './transforms.ts';

const STAMP = '2026-12-01';
const SNAPSHOT_RULES: SnapshotRule[] = [
  { from: 'https://cdn.jsdelivr.net/gh/bubblfan/emu@master', to: `_mirror/gh/bubblfan/emu@master-${STAMP}` },
  { from: 'https://cdn.jsdelivr.net/gh/ap-math-class/emu@master', to: `_mirror/gh/ap-math-class/emu@master-${STAMP}` },
  { from: 'https://cdnjs.cloudflare.com/ajax/libs/gsap/latest', to: `_mirror/cdnjs/gsap@latest-${STAMP}` },
  { from: 'https://cdnjs.cloudflare.com/ajax/libs/toastr.js/latest', to: `_mirror/cdnjs/toastr.js@latest-${STAMP}` },
];
const LOCAL = path.join(SCRAPE, 'mirror-f');
const SHOTS = path.join(SCRAPE, 'mirror-check');
const NG = path.join(ROOT, 'scripts', 'normalize-games');
const TEXT_EXT = /\.(js|mjs|css|html?|json|txt|xml|svg)$/i;
const TYPES: Record<string, string> = {
  js: 'application/javascript',
  mjs: 'application/javascript',
  css: 'text/css',
  html: 'text/html',
  htm: 'text/html',
  json: 'application/json',
  wasm: 'application/wasm',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  ico: 'image/x-icon',
  swf: 'application/x-shockwave-flash',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  txt: 'text/plain',
  xml: 'application/xml',
};
const typeOf = (p: string) => TYPES[(p.split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream';
const BLOCKED_RE = new RegExp(`^https?://cdn\\.jsdelivr\\.net/gh/(${BLOCKED_JSDELIVR_USERS.join('|')})/`, 'i');

type FileRec = { bucket: string; rel: string; bytes: number; lfs: boolean };
const files = new Map<string, FileRec>();

async function saveLocal(dirKey: string, rel: string, body: Buffer) {
  const local = path.join(LOCAL, dirKey, ...rel.split('/'));
  await mkdir(path.dirname(local), { recursive: true });
  await writeFile(local, body);
}

async function fromGitHub(
  user: string,
  repo: string,
  commit: string,
  rel: string,
): Promise<{ status: number; body: Buffer | null; lfs: boolean }> {
  const dirKey = path.join('gh', user, `${repo}@${commit}`);
  const local = path.join(LOCAL, dirKey, ...rel.split('/'));
  if (await exists(local)) return { status: 200, body: await readFile(local), lfs: false };
  let res = await fetch(
    `https://raw.githubusercontent.com/${user}/${repo}/${commit}/${rel.split('/').map(encodeURIComponent).join('/')}`,
    { headers: { 'User-Agent': 'fortind-mirror' } },
  ).catch(() => null);
  if (!res || !res.ok) return { status: res?.status ?? 0, body: null, lfs: false };
  let body = Buffer.from(await res.arrayBuffer());
  let lfs = false;
  if (body.length < 400 && body.toString('utf8').startsWith('version https://git-lfs.github.com/spec/v1')) {
    res = await fetch(`https://media.githubusercontent.com/media/${user}/${repo}/${commit}/${rel}`, {
      headers: { 'User-Agent': 'fortind-mirror' },
    }).catch(() => null);
    if (!res || !res.ok) return { status: res?.status ?? 0, body: null, lfs: true };
    body = Buffer.from(await res.arrayBuffer());
    lfs = true;
  }
  await saveLocal(dirKey, rel, body);
  return { status: 200, body, lfs };
}

async function fromSnapshot(rule: SnapshotRule, rel: string): Promise<{ status: number; body: Buffer | null }> {
  const dirKey = rule.to.replace(/^_mirror\//, '');
  const local = path.join(LOCAL, dirKey, ...rel.split('/'));
  if (await exists(local)) return { status: 200, body: await readFile(local) };
  const res = await fetch(`${rule.from}/${rel}`, { headers: { 'User-Agent': BROWSER_UA } }).catch(() => null);
  if (!res || !res.ok) return { status: res?.status ?? 0, body: null };
  const body = Buffer.from(await res.arrayBuffer());
  await saveLocal(dirKey, rel, body);
  return { status: 200, body };
}

const repoCache = new Map<string, Promise<{ exists: boolean; refs: Record<string, string> }>>();
function repoInfo(user: string, repo: string) {
  const key = `${user}/${repo}`.toLowerCase();
  if (!repoCache.has(key))
    repoCache.set(
      key,
      lsRemote(`https://github.com/${user}/${repo}`).then((r) => ({ exists: r.ok, refs: r.refs })),
    );
  return repoCache.get(key)!;
}

function resolveCommit(refs: Record<string, string>, ref: string): { commit: string | null; resolvedFrom: string } {
  if (/^[0-9a-f]{40}$/i.test(ref)) return { commit: ref.toLowerCase(), resolvedFrom: 'pinned commit in the game file' };
  const branch = refs[`refs/heads/${ref}`] ?? refs[`refs/tags/${ref}`];
  if (ref && branch) return { commit: branch, resolvedFrom: `${ref} → ${branch.slice(0, 7)} (git ls-remote)` };
  if (refs['HEAD'])
    return {
      commit: refs['HEAD'],
      resolvedFrom: ref
        ? `"${ref}" no longer exists on GitHub; used the default branch HEAD ${refs['HEAD'].slice(0, 7)}`
        : `no version in URL; default branch HEAD ${refs['HEAD'].slice(0, 7)}`,
    };
  return { commit: null, resolvedFrom: 'no refs' };
}

async function main() {
  const f = flags();
  const only = typeof f.only === 'string' ? f.only.split(',') : null;
  const site = await readJson<any>(path.join(ROOT, 'src', 'data', 'site.json'));
  const playUrl: string = site.playUrl;
  const plan = await readJson<any>(path.join(SCRAPE, 'hosting-plan.json'));
  await mkdir(SHOTS, { recursive: true });

  const affected: { item: any; original: string; blocked: string[]; snaps: SnapshotRule[] }[] = [];
  for (const item of plan.items) {
    if (only && !only.includes(item.slug)) continue;
    const file =
      item.source?.type === 'archive'
        ? path.join(ARCHIVE_DIR, item.source.file)
        : item.source?.type === 'embed-code'
          ? path.join(ROOT, item.source.file)
          : null;
    if (!file) continue;
    const original = await readFile(file, 'utf8');
    const blocked = blockedGhRefs(original).map((r) => `${r.user}/${r.repo}@${r.ref}`);
    const snaps = SNAPSHOT_RULES.filter((r) => snapshotRuleRe(r).test(original));
    if (blocked.length || snaps.length) affected.push({ item, original, blocked, snaps });
  }
  log(`hosted games that need the R2 mirror: ${affected.length}`);

  const pins: Record<string, string> = {};
  const repoRows = new Map<string, any>();
  for (const a of affected) {
    for (const key of a.blocked) {
      if (repoRows.has(key)) continue;
      const [ur, ref] = key.split('@');
      const [user, repo] = ur.split('/');
      const info = await repoInfo(user, repo);
      const res = info.exists ? resolveCommit(info.refs, ref) : { commit: null, resolvedFrom: 'GitHub repo not found' };
      if (res.commit) pins[key] = res.commit;
      repoRows.set(key, {
        user,
        repo,
        ref: ref || null,
        repoExists: info.exists,
        commit: res.commit,
        resolvedFrom: res.resolvedFrom,
      });
    }
  }

  const browser = await chromium.launch({ headless: true, args: GPU_ARGS });
  const results: any[] = [];
  for (const a of affected) {
    const rewrite = (t: string) =>
      rewriteSnapshots(rewriteForMirror(t, playUrl, pins).text, playUrl, SNAPSHOT_RULES).text;
    const html = rewrite(applyFixE(removeApprovedScripts(a.original).html).html);
    const gameUrl = `${playUrl}/${a.item.target}`;
    const used = new Set<string>();
    const missing = new Set<string>();
    const stillJsdelivr = new Set<string>();
    const stillOriginal = new Set<string>();
    const ctx = await newGameContext(browser);
    const send = (r: Route, rel: string, body: Buffer) =>
      r.fulfill({
        status: 200,
        contentType: typeOf(rel),
        body: TEXT_EXT.test(rel) ? Buffer.from(rewrite(body.toString('utf8')), 'utf8') : body,
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    const serveSnapshot = async (r: Route, rule: SnapshotRule, rel: string) => {
      if (!rel || rel.endsWith('/')) return r.fulfill({ status: 404, body: '' });
      const got = await fromSnapshot(rule, rel);
      if (!got.body) {
        missing.add(`${rule.from}/${rel} (${got.status})`);
        return r.fulfill({ status: 404, body: '' });
      }
      used.add(`${rule.to}/${rel}`);
      files.set(`${rule.to}/${rel}`, { bucket: rule.to, rel, bytes: got.body.length, lfs: false });
      return send(r, rel, got.body);
    };
    await ctx.route(
      (u) => u.href === gameUrl,
      (r) => r.fulfill({ contentType: 'text/html', body: html }),
    );
    await ctx.route(
      (u) => u.href.startsWith(`${playUrl}/_mirror/`),
      async (r) => {
        const href = r.request().url().split(/[?#]/)[0];
        const rule = SNAPSHOT_RULES.find((x) => href.startsWith(`${playUrl}/${x.to}/`));
        if (rule) return serveSnapshot(r, rule, decodeURIComponent(href.slice(`${playUrl}/${rule.to}/`.length)));
        const m = new URL(href).pathname.match(/^\/_mirror\/gh\/([^/]+)\/([^/@]+)@([0-9a-f]{40})\/(.+)$/);
        if (!m || m[4].endsWith('/')) return r.fulfill({ status: 404, body: '' });
        const rel = decodeURIComponent(m[4]);
        const got = await fromGitHub(m[1], m[2], m[3], rel);
        const bucket = `_mirror/gh/${m[1]}/${m[2]}@${m[3]}`;
        if (!got.body) {
          missing.add(`${bucket}/${rel} (GitHub ${got.status})`);
          return r.fulfill({ status: 404, body: '' });
        }
        used.add(`${bucket}/${rel}`);
        files.set(`${bucket}/${rel}`, { bucket, rel, bytes: got.body.length, lfs: got.lfs });
        return send(r, rel, got.body);
      },
    );
    await ctx.route(
      (u) => SNAPSHOT_RULES.some((x) => u.href.startsWith(x.from + '/')),
      async (r) => {
        const href = r.request().url().split(/[?#]/)[0];
        const rule = SNAPSHOT_RULES.find((x) => href.startsWith(x.from + '/'))!;
        stillOriginal.add(href);
        return serveSnapshot(r, rule, decodeURIComponent(href.slice(rule.from.length + 1)));
      },
    );
    await ctx.route(
      (u) => BLOCKED_RE.test(u.href),
      (r) => {
        stillJsdelivr.add(r.request().url());
        return r.fulfill({ status: 403, body: 'blocked' });
      },
    );
    const longWait =
      /emulated|loader|port|unity/.test(a.item.kind ?? '') ||
      /minecraft|emulat|retro/.test(a.item.path) ||
      a.item.source.type === 'embed-code' ||
      a.snaps.some((s) => /emu@/.test(s.to));
    const { result } = await renderInHarness(ctx, {
      siteUrl: site.siteUrl,
      gameUrl,
      shot: path.join(SHOTS, `${a.item.slug}.png`),
      longWait,
    });
    await ctx.close();
    const gone = a.blocked.filter((k) => !pins[k]);
    results.push({
      slug: a.item.slug,
      path: a.item.path,
      source: a.item.source,
      blockedRefs: a.blocked,
      reposGone: gone,
      snapshots: a.snaps.map((s) => s.to),
      render: {
        ...result,
        mirrorFilesUsed: [...used].sort(),
        missingUpstream: [...missing],
        stillRequestedFromJsdelivr: [...stillJsdelivr].slice(0, 30),
        stillRequestedFromOriginal: [...stillOriginal].slice(0, 30),
      },
    });
    log(
      `${a.item.slug}: ${result.ok ? 'renders' : 'BLANK/ERROR'} (mirror files ${used.size}, missing ${missing.size}, still jsDelivr ${stillJsdelivr.size})${gone.length ? ` repo gone: ${gone.join(', ')}` : ''}`,
    );
  }
  await browser.close();

  const merge = <T extends { slug?: string }>(prev: T[], next: T[], key: (x: T) => string) =>
    only ? [...prev.filter((p) => !next.some((n) => key(n) === key(p))), ...next] : next;
  const fileList = (bucket: string) => [...files.values()].filter((x) => x.bucket === bucket);

  const prevF = await readJsonOr<any>(path.join(SCRAPE, 'fix-f.json'), { repos: [], games: [] });
  const fRows = [...repoRows.entries()].map(([key, r]) => {
    const list = r.commit ? fileList(`_mirror/gh/${r.user}/${r.repo}@${r.commit}`) : [];
    const prev = prevF.repos.find((x: any) => x.jsdelivr === `gh/${key}`);
    const paths = new Set<string>([...(only && prev?.files ? prev.files : []), ...list.map((x) => x.rel)]);
    return {
      jsdelivr: `gh/${key}`,
      ...r,
      files: [...paths].sort(),
      bytes: list.reduce((s, x) => s + x.bytes, 0) || (only ? (prev?.bytes ?? 0) : 0),
      lfsFiles: list.filter((x) => x.lfs).map((x) => x.rel),
    };
  });
  const fGames = results
    .filter((r) => r.blockedRefs.length)
    .map((r) => ({
      slug: r.slug,
      path: r.path,
      source: r.source,
      refs: r.blockedRefs,
      reposGone: r.reposGone,
      fixF: r.reposGone.length < r.blockedRefs.length,
      render: r.render,
    }));
  const fixF = {
    generatedAt: new Date().toISOString(),
    repos: merge(prevF.repos, fRows, (x: any) => x.jsdelivr),
    games: merge(prevF.games, fGames, (x: any) => x.slug),
  };
  await writeJson(path.join(SCRAPE, 'fix-f.json'), fixF);
  await writeJson(path.join(NG, 'fix-f-pins.json'), {
    generatedAt: fixF.generatedAt,
    note: '',
    mirrorPrefix: '/_mirror/gh',
    repos: fixF.repos.map(({ bytes, lfsFiles, ...r }: any) => ({ ...r, bytes })),
    games: fixF.games.map((g: any) => ({
      slug: g.slug,
      path: g.path,
      refs: g.refs,
      reposGone: g.reposGone,
      renders: g.render.ok,
    })),
  });

  const prevS = await readJsonOr<any>(path.join(NG, 'mirror-snapshots.json'), { snapshots: [], games: [] });
  const sGames = results
    .filter((r) => r.snapshots.length)
    .map((r) => ({ slug: r.slug, path: r.path, rules: r.snapshots, renders: r.render.ok }));
  const snapshots = SNAPSHOT_RULES.map((rule) => {
    const prev = prevS.snapshots.find((x: any) => x.to === rule.to);
    const paths = new Set<string>([...(only ? (prev?.files ?? []) : []), ...fileList(rule.to).map((x) => x.rel)]);
    return { from: rule.from, to: rule.to, capturedFrom: `what the CDN served on ${STAMP}`, files: [...paths].sort() };
  });
  await writeJson(path.join(NG, 'mirror-snapshots.json'), {
    generatedAt: new Date().toISOString(),
    note: '',
    snapshots,
    games: merge(prevS.games ?? [], sGames, (x: any) => x.slug),
  });
  const total = [...files.values()].reduce((s, x) => s + x.bytes, 0);
  log(
    `mirror: ${files.size} files (${(total / 1048576).toFixed(1)} MiB) used this run; outputs in scripts/normalize-games/{fix-f-pins,mirror-snapshots}.json`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
