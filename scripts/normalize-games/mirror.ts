import { chromium, type BrowserContext, type Route } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ARCHIVE_DIR, ROOT, SCRAPE, flags, log, readJson, readJsonOr, writeJson, exists } from '../lib/common.ts';
import { GPU_ARGS, newGameContext, renderInHarness } from '../lib/render.ts';
import {
  applyFixE,
  blockedGhRefs,
  removeApprovedScripts,
  rewriteForMirror,
  rewriteSnapshots,
  snapshotRuleRe,
  type SnapshotRule,
  BLOCKED_JSDELIVR_USERS,
} from './transforms.ts';
import { TEXT_EXT, typeOf, BROWSER_UA, lsRemote } from '../lib/http.ts';
import { pathToFileURL } from 'node:url';

export const STAMP = '2026-12-01';
export const SNAPSHOT_RULES: SnapshotRule[] = [
  { from: 'https://cdn.jsdelivr.net/gh/bubblfan/emu@master', to: `_mirror/gh/bubblfan/emu@master-${STAMP}` },
  { from: 'https://cdn.jsdelivr.net/gh/ap-math-class/emu@master', to: `_mirror/gh/ap-math-class/emu@master-${STAMP}` },
  { from: 'https://cdnjs.cloudflare.com/ajax/libs/gsap/latest', to: `_mirror/cdnjs/gsap@latest-${STAMP}` },
  { from: 'https://cdnjs.cloudflare.com/ajax/libs/toastr.js/latest', to: `_mirror/cdnjs/toastr.js@latest-${STAMP}` },
];
export const LOCAL = path.join(SCRAPE, 'mirror-f');
export const BLOCKED_RE = new RegExp(`^https?://cdn\\.jsdelivr\\.net/gh/(${BLOCKED_JSDELIVR_USERS.join('|')})/`, 'i');

export const GH_MIRROR_KEY = /^_mirror\/gh\/([^/]+)\/([^/@]+)@([0-9a-f]{40})\/(.+)$/;

export type FileRec = { bucket: string; rel: string; bytes: number; lfs: boolean };

function localPath(bucket: string, rel: string): string | null {
  const dir = path.join(LOCAL, bucket.replace(/^_mirror\//, ''));
  const file = path.join(dir, ...rel.split('/'));
  return dir.startsWith(LOCAL + path.sep) && file.startsWith(dir + path.sep) ? file : null;
}

async function saveLocal(local: string, body: Buffer) {
  await mkdir(path.dirname(local), { recursive: true });
  await writeFile(local, body);
}

export async function fromGitHub(
  user: string,
  repo: string,
  commit: string,
  rel: string,
): Promise<{ status: number; body: Buffer | null; lfs: boolean }> {
  const local = localPath(`_mirror/gh/${user}/${repo}@${commit}`, rel);
  if (!local) return { status: 400, body: null, lfs: false };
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
  await saveLocal(local, body);
  return { status: 200, body, lfs };
}

export async function fromSnapshot(rule: SnapshotRule, rel: string): Promise<{ status: number; body: Buffer | null }> {
  const local = localPath(rule.to, rel);
  if (!local) return { status: 400, body: null };
  if (await exists(local)) return { status: 200, body: await readFile(local) };
  const res = await fetch(`${rule.from}/${rel}`, { headers: { 'User-Agent': BROWSER_UA } }).catch(() => null);
  if (!res || !res.ok) return { status: res?.status ?? 0, body: null };
  const body = Buffer.from(await res.arrayBuffer());
  await saveLocal(local, body);
  return { status: 200, body };
}

const repoCache = new Map<string, Promise<{ exists: boolean; refs: Record<string, string> }>>();
export function repoInfo(user: string, repo: string) {
  const key = `${user}/${repo}`.toLowerCase();
  if (!repoCache.has(key))
    repoCache.set(
      key,
      lsRemote(`https://github.com/${user}/${repo}`).then((r) => ({ exists: r.ok, refs: r.refs })),
    );
  return repoCache.get(key)!;
}

export function resolveCommit(
  refs: Record<string, string>,
  ref: string,
): { commit: string | null; resolvedFrom: string } {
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

export type MirrorLog = {
  files: Map<string, FileRec>;
  used: Set<string>;
  missing: Set<string>;
  stillJsdelivr: Set<string>;
  stillOriginal: Set<string>;
};

export function newMirrorLog(files = new Map<string, FileRec>()): MirrorLog {
  return { files, used: new Set(), missing: new Set(), stillJsdelivr: new Set(), stillOriginal: new Set() };
}

export async function mirrorRoutes(
  ctx: BrowserContext,
  opts: { playUrls: string[]; rewrite: (text: string) => string; rules?: SnapshotRule[]; log: MirrorLog },
) {
  const rules = opts.rules ?? SNAPSHOT_RULES;
  const { log } = opts;
  const send = (r: Route, rel: string, body: Buffer) =>
    r.fulfill({
      status: 200,
      contentType: typeOf(rel),
      body: TEXT_EXT.test(rel) ? Buffer.from(opts.rewrite(body.toString('utf8')), 'utf8') : body,
      headers: { 'Access-Control-Allow-Origin': '*' },
    });
  const serveSnapshot = async (r: Route, rule: SnapshotRule, rel: string) => {
    if (!rel || rel.endsWith('/')) return r.fulfill({ status: 404, body: '' });
    const got = await fromSnapshot(rule, rel);
    if (!got.body) {
      log.missing.add(`${rule.from}/${rel} (${got.status})`);
      return r.fulfill({ status: 404, body: '' });
    }
    log.used.add(`${rule.to}/${rel}`);
    log.files.set(`${rule.to}/${rel}`, { bucket: rule.to, rel, bytes: got.body.length, lfs: false });
    return send(r, rel, got.body);
  };
  const mirrorBaseOf = (href: string) => opts.playUrls.find((p) => href.startsWith(`${p}/_mirror/`));
  await ctx.route(
    (u) => !!mirrorBaseOf(u.href),
    async (r) => {
      const href = r.request().url().split(/[?#]/)[0];
      const playUrl = mirrorBaseOf(href)!;
      const rule = rules.find((x) => href.startsWith(`${playUrl}/${x.to}/`));
      if (rule) return serveSnapshot(r, rule, decodeURIComponent(href.slice(`${playUrl}/${rule.to}/`.length)));
      const m = new URL(href).pathname.slice(1).match(GH_MIRROR_KEY);
      if (!m || m[4].endsWith('/')) return r.fulfill({ status: 404, body: '' });
      const rel = decodeURIComponent(m[4]);
      const got = await fromGitHub(m[1], m[2], m[3], rel);
      const bucket = `_mirror/gh/${m[1]}/${m[2]}@${m[3]}`;
      if (!got.body) {
        log.missing.add(`${bucket}/${rel} (GitHub ${got.status})`);
        return r.fulfill({ status: 404, body: '' });
      }
      log.used.add(`${bucket}/${rel}`);
      log.files.set(`${bucket}/${rel}`, { bucket, rel, bytes: got.body.length, lfs: got.lfs });
      return send(r, rel, got.body);
    },
  );
  await ctx.route(
    (u) => rules.some((x) => u.href.startsWith(x.from + '/')),
    async (r) => {
      const href = r.request().url().split(/[?#]/)[0];
      const rule = rules.find((x) => href.startsWith(x.from + '/'))!;
      log.stillOriginal.add(href);
      return serveSnapshot(r, rule, decodeURIComponent(href.slice(rule.from.length + 1)));
    },
  );
  await ctx.route(
    (u) => BLOCKED_RE.test(u.href),
    (r) => {
      log.stillJsdelivr.add(r.request().url());
      return r.fulfill({ status: 403, body: 'blocked' });
    },
  );
}

const SHOTS = path.join(SCRAPE, 'mirror-check');
const NG = path.join(ROOT, 'scripts', 'normalize-games');
const files = new Map<string, FileRec>();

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
      log(`${key}: ${res.resolvedFrom}`);
      repoRows.set(key, {
        user,
        repo,
        ref: ref || null,
        repoExists: info.exists,
        commit: res.commit,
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
    const mlog = newMirrorLog(files);
    const ctx = await newGameContext(browser);
    await ctx.route(
      (u) => u.href === gameUrl,
      (r) => r.fulfill({ contentType: 'text/html', body: html }),
    );
    await mirrorRoutes(ctx, { playUrls: [playUrl], rewrite, rules: SNAPSHOT_RULES, log: mlog });
    const { used, missing, stillJsdelivr, stillOriginal } = mlog;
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
    mirrorPrefix: '/_mirror/gh',
    repos: fixF.repos.map(({ bytes, lfsFiles, resolvedFrom, ...r }: any) => ({ ...r, bytes })),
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
    return { from: rule.from, to: rule.to, files: [...paths].sort() };
  });
  await writeJson(path.join(NG, 'mirror-snapshots.json'), {
    generatedAt: new Date().toISOString(),
    snapshots,
    games: merge(prevS.games ?? [], sGames, (x: any) => x.slug),
  });
  const total = [...files.values()].reduce((s, x) => s + x.bytes, 0);
  log(
    `mirror: ${files.size} files (${(total / 1048576).toFixed(1)} MiB) used this run; outputs in scripts/normalize-games/{fix-f-pins,mirror-snapshots}.json`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
