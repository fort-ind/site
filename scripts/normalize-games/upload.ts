import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ARCHIVE_DIR, ROOT, SCRAPE, flags, log, readJson, readJsonOr, writeJson } from '../lib/common.ts';
import { contentHeaders } from '../lib/http.ts';
import { classify } from '../lib/wrapper.ts';
import {
  CACHE_CONTROL,
  MIRROR_CACHE_CONTROL,
  R2,
  SERVICE_WORKER,
  loadR2Env,
  md5,
  mirrorBody,
  putMirror,
  type Uploaded,
} from '../ingest/r2.ts';
import { gameFixes, normalizeWrapper } from './transforms.ts';

const OUT = path.join(SCRAPE, 'r2-upload');
const MANIFEST = path.join(SCRAPE, 'r2-upload.json');
const RESULT = path.join(SCRAPE, 'r2-upload-result.json');
const NG = path.join(ROOT, 'scripts', 'normalize-games');
const FREE_TIER_BYTES = 10e9;

type PlanItem = {
  path: string;
  slug: string;
  target: string;
  origin: string;
  source: { type: 'archive' | 'embed-code'; file: string };
};

type Entry = {
  key: string;
  bytes: number;
  md5: string;
  contentType: string;
  contentEncoding?: string;
  cacheControl: string;
  kind: 'game' | 'mirror';
  slug?: string;
  path?: string;
  origin?: string;
  source?: string;
  gameKind?: string;
  changes?: string[];
};

type Manifest = { generatedAt: string; playUrl: string; entries: Entry[]; problems: string[]; warnings: string[] };

const mib = (n: number) => `${(n / 1048576).toFixed(1)} MiB`;

function sourceFile(item: PlanItem) {
  return item.source.type === 'archive' ? path.join(ARCHIVE_DIR, item.source.file) : path.join(ROOT, item.source.file);
}

function checkKey(key: string) {
  if (!key.includes('/')) throw new Error(`refusing a key at the bucket root: ${key}`);
  if (SERVICE_WORKER.test(key)) throw new Error(`refusing a service worker: ${key}`);
  if (key.split('/').some((p) => p === '' || p === '.' || p === '..')) throw new Error(`unsafe key: ${key}`);
}

async function keptScripts(): Promise<Record<string, string[]>> {
  const fixE = await readJsonOr<{ results: { slug: string; step: number; scripts: string[] }[] }>(
    path.join(SCRAPE, 'fix-e.json'),
    { results: [] },
  );
  return Object.fromEntries(fixE.results.filter((r) => r.step === 2).map((r) => [r.slug, r.scripts]));
}

async function mirrorKeys(): Promise<string[]> {
  const pins = await readJson<{ repos: { user: string; repo: string; commit: string | null; files: string[] }[] }>(
    path.join(NG, 'fix-f-pins.json'),
  );
  const snaps = await readJson<{ snapshots: { to: string; files: string[] }[] }>(
    path.join(NG, 'mirror-snapshots.json'),
  );
  const keys = new Set<string>();
  for (const r of pins.repos)
    if (r.commit) for (const f of r.files) keys.add(`_mirror/gh/${r.user}/${r.repo}@${r.commit}/${f}`);
  for (const s of snaps.snapshots) for (const f of s.files) keys.add(`${s.to}/${f}`);
  for (const m of gameFixes().mirror) for (const f of m.files) keys.add(`_mirror/gh/${m.repo}@${m.commit}/${f}`);
  return [...keys].sort();
}

function entryFor(key: string, body: Buffer, kind: Entry['kind'], extra: Partial<Entry> = {}): Entry {
  const { contentType, contentEncoding } = contentHeaders(key);
  return {
    key,
    bytes: body.length,
    md5: md5(body),
    contentType,
    ...(contentEncoding ? { contentEncoding } : {}),
    cacheControl: kind === 'mirror' ? MIRROR_CACHE_CONTROL : CACHE_CONTROL,
    kind,
    ...extra,
  };
}

async function save(key: string, body: Buffer) {
  const file = path.join(OUT, ...key.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
}

function unresolvedMirrorUrls(text: string, playUrl: string, keys: string[]): string[] {
  const out = new Set<string>();
  const re = new RegExp(`${playUrl.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/(_mirror/[^"'\\s)<>\`]+)`, 'g');
  for (const m of text.matchAll(re)) {
    const key = decodeURIComponent(m[1].split(/[?#]/)[0]);
    if (keys.some((k) => k.startsWith(key))) continue;
    out.add(key);
  }
  return [...out];
}

async function build(only: string[] | null): Promise<Manifest> {
  const site = await readJson<{ playUrl: string }>(path.join(ROOT, 'src', 'data', 'site.json'));
  const plan = await readJson<{ items: PlanItem[] }>(path.join(SCRAPE, 'hosting-plan.json'));
  const keep = await keptScripts();
  const mirror = await mirrorKeys();
  const entries: Entry[] = [];
  const problems: string[] = [];
  const warnings: string[] = [];
  const texts: { owner: string; text: string }[] = [];

  for (const item of plan.items) {
    if (only && !only.includes(item.slug)) continue;
    checkKey(item.target);
    const html = await readFile(sourceFile(item), 'utf8');
    const cl = classify(html);
    const n = normalizeWrapper(html, { playUrl: site.playUrl, kind: cl.kind, keepScripts: keep[item.slug] ?? [] });
    const body = Buffer.from(n.html, 'utf8');
    await save(item.target, body);
    texts.push({ owner: item.slug, text: n.html });
    entries.push(
      entryFor(item.target, body, 'game', {
        slug: item.slug,
        path: item.path,
        origin: item.origin,
        source: item.source.type === 'archive' ? `archive ${item.source.file}` : item.source.file,
        gameKind: cl.kind,
        changes: n.changes.map((c) => `${c.transform}: ${c.detail}`),
      }),
    );
  }

  for (const key of mirror) {
    checkKey(key);
    const body = await mirrorBody(key, site.playUrl);
    await save(key, body);
    if (/\.(js|mjs|css|html?|json)$/i.test(key)) texts.push({ owner: key, text: body.toString('utf8') });
    entries.push(entryFor(key, body, 'mirror'));
  }

  for (const t of texts)
    for (const key of unresolvedMirrorUrls(t.text, site.playUrl, mirror))
      if (key.endsWith('/'))
        warnings.push(
          `${t.owner} has the base folder ${key}, with no mirror file under it (fine unless it loads relative files)`,
        );
      else problems.push(`${t.owner} points at ${key}, which is not in the mirror`);

  const manifest: Manifest = {
    generatedAt: new Date().toISOString(),
    playUrl: site.playUrl,
    entries,
    problems,
    warnings,
  };
  await writeJson(MANIFEST, manifest);
  const games = entries.filter((e) => e.kind === 'game');
  const mirrored = entries.filter((e) => e.kind === 'mirror');
  const sum = (list: Entry[]) => list.reduce((n, e) => n + e.bytes, 0);
  log(
    `built ${games.length} game file(s) (${mib(sum(games))}) + ${mirrored.length} mirror file(s) (${mib(sum(mirrored))})`,
  );
  log(`total ${mib(sum(entries))} in scrape/r2-upload/, manifest scrape/r2-upload.json`);
  for (const w of warnings) log(`note: ${w}`);
  for (const p of problems) log(`PROBLEM ${p}`);
  return manifest;
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

async function upload(manifest: Manifest) {
  const { env, missing } = loadR2Env();
  if (!env) throw new Error(`R2 credentials missing: ${missing.join(', ')}`);
  const r2 = new R2(env);
  const done: (Uploaded & { kind: Entry['kind'] })[] = [];
  const failed: { key: string; error: string }[] = [];
  let count = 0;
  await pool(manifest.entries, 6, async (e) => {
    try {
      const body = await readFile(path.join(OUT, ...e.key.split('/')));
      if (md5(body) !== e.md5) throw new Error('the built file changed since the manifest was written');
      const res = e.kind === 'mirror' ? await putMirror(r2, e.key, body) : await r2.put(e.key, body);
      if (!res.verified) throw new Error('the copy read back from R2 does not match');
      done.push({ ...res, kind: e.kind });
    } catch (err) {
      failed.push({ key: e.key, error: String((err as Error).message ?? err).slice(0, 300) });
    }
    if (++count % 50 === 0) log(`  ${count}/${manifest.entries.length}`);
  });

  const bucket = await r2.listSizes('');
  const bucketBytes = bucket.reduce((n, o) => n + o.size, 0);
  const byTop: Record<string, { objects: number; bytes: number }> = {};
  for (const o of bucket) {
    const top = o.key.split('/')[0];
    const t = (byTop[top] ??= { objects: 0, bytes: 0 });
    t.objects++;
    t.bytes += o.size;
  }
  const result = {
    generatedAt: new Date().toISOString(),
    bucket: env.bucket,
    uploaded: done.filter((d) => !d.skipped).length,
    uploadedBytes: done.filter((d) => !d.skipped).reduce((n, d) => n + d.bytes, 0),
    mirrorAlreadyThere: done.filter((d) => d.skipped).map((d) => d.key),
    mirrorDiffers: done.filter((d) => d.differs).map((d) => d.key),
    failed,
    bucketObjects: bucket.length,
    bucketBytes,
    freeTierPercent: Math.round((bucketBytes / FREE_TIER_BYTES) * 10000) / 100,
    rootObjects: bucket.filter((o) => !o.key.includes('/')).map((o) => o.key),
    serviceWorkers: bucket.filter((o) => SERVICE_WORKER.test(o.key)).map((o) => o.key),
    byTopFolder: Object.fromEntries(Object.entries(byTop).sort(([, a], [, b]) => b.bytes - a.bytes)),
  };
  await writeJson(RESULT, result);
  log(
    `uploaded and verified ${result.uploaded} object(s) (${mib(result.uploadedBytes)}); ${result.mirrorAlreadyThere.length} mirror file(s) were already there (${result.mirrorDiffers.length} differ); ${failed.length} failed`,
  );
  log(
    `bucket ${env.bucket}: ${bucket.length} object(s), ${mib(bucketBytes)} = ${result.freeTierPercent}% of the 10 GB free tier; root objects: ${result.rootObjects.length}; service workers: ${result.serviceWorkers.length}`,
  );
  for (const f of failed) log(`FAILED ${f.key}: ${f.error}`);
  if (failed.length || result.rootObjects.length || result.serviceWorkers.length) process.exitCode = 1;
}

async function main() {
  const f = flags();
  const only = typeof f.only === 'string' ? f.only.split(',') : null;
  const manifest = await build(only);
  if (manifest.problems.length) {
    log(`${manifest.problems.length} problem(s): fix them before uploading`);
    process.exitCode = 1;
    return;
  }
  if (f.upload) await upload(manifest);
  else log('nothing uploaded (add --upload to send it to R2)');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
