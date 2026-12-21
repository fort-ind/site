import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AwsClient } from 'aws4fetch';
import { TEXT_EXT, contentHeaders } from '../lib/http.ts';
import { ownOriginUrl } from '../game-origin/lib.ts';
import { GH_MIRROR_KEY, SNAPSHOT_RULES, fromGitHub, fromSnapshot } from '../normalize-games/mirror.ts';
import { rewriteMirrors } from '../normalize-games/transforms.ts';
import { ROOT, SLUG_RE, findGame, listFiles, loadSiteData, type SiteData, type Tx } from './site-data.ts';

export const TEST_PREFIX = '_test/';
export const STAGING = path.join(ROOT, 'games-upload');
export const SERVICE_WORKER = /(^|\/)(sw|service-worker|serviceworker)\.js$/i;
export const CACHE_CONTROL = 'public, max-age=3600';
export const MIRROR_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const RESERVED = new Set(['_mirror', '_test', 'pages', 'tools', 'apps', 'emulators']);
const MANIFEST_SUFFIX = '.mirror.json';

export type R2Env = { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string };

const ENV_NAMES: Record<keyof R2Env, string> = {
  accountId: 'R2_ACCOUNT_ID',
  accessKeyId: 'R2_ACCESS_KEY_ID',
  secretAccessKey: 'R2_SECRET_ACCESS_KEY',
  bucket: 'R2_BUCKET',
};

function devVars(): Record<string, string> {
  const file = path.join(ROOT, '.dev.vars');
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

export function loadR2Env(): { env: R2Env | null; missing: string[] } {
  const file = devVars();
  const get = (name: string) => process.env[name]?.trim() || file[name]?.trim() || '';
  const env = Object.fromEntries(Object.entries(ENV_NAMES).map(([key, name]) => [key, get(name)])) as R2Env;
  const missing = Object.entries(ENV_NAMES)
    .filter(([key]) => !env[key as keyof R2Env])
    .map(([, name]) => name);
  return { env: missing.length ? null : env, missing };
}

function r2FromEnv(): R2 {
  const { env, missing } = loadR2Env();
  if (!env) throw new Error(`R2 credentials missing: ${missing.join(', ')} (put them in .dev.vars or the environment)`);
  return new R2(env);
}

export type Uploaded = { key: string; bytes: number; verified: boolean; skipped?: boolean; differs?: boolean };

export const md5 = (body: Buffer) => createHash('md5').update(body).digest('hex');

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
    return `${this.base}/${key.split('/').map(encodeURIComponent).join('/')}`;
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

  async put(key: string, body: Buffer, cacheControl = CACHE_CONTROL): Promise<Uploaded> {
    if (!key.includes('/')) throw new Error(`refusing to upload at the bucket root: ${key}`);
    if (SERVICE_WORKER.test(key)) throw new Error(`refusing to upload a service worker: ${key}`);
    const { contentType, contentEncoding } = contentHeaders(key);
    const headers: Record<string, string> = { 'Content-Type': contentType, 'Cache-Control': cacheControl };
    if (contentEncoding) headers['Content-Encoding'] = contentEncoding;
    const res = await this.client.fetch(this.url(key), { method: 'PUT', headers, body: new Uint8Array(body) });
    if (!res.ok) throw new Error(`R2 PUT ${key}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const stored = await this.head(key);
    return { key, bytes: body.length, verified: !!stored && stored.etag === md5(body) && stored.size === body.length };
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listSizes(prefix)).map((o) => o.key);
  }

  async listSizes(prefix: string): Promise<{ key: string; size: number }[]> {
    const objects: { key: string; size: number }[] = [];
    let token: string | null = null;
    do {
      const query = new URLSearchParams({ 'list-type': '2', prefix });
      if (token) query.set('continuation-token', token);
      const res = await this.client.fetch(`${this.base}?${query}`, { method: 'GET' });
      if (!res.ok) throw new Error(`R2 LIST ${prefix}: HTTP ${res.status}`);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = m[1].match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
        const size = m[1].match(/<Size>(\d+)<\/Size>/)?.[1];
        if (key) objects.push({ key: decodeXml(key), size: Number(size ?? 0) });
      }
      const next = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] ?? '';
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? decodeXml(next) || null : null;
    } while (token);
    return objects;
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

function manifestFile(slug: string) {
  return path.join(STAGING, `${slug}${MANIFEST_SUFFIX}`);
}

export function stageGame(tx: Tx, slug: string, html: string, files: Map<string, Buffer>, mirrorKeys: string[]) {
  const dir = path.join(STAGING, slug);
  if (existsSync(dir)) for (const rel of listFiles(dir)) tx.remove(path.join(dir, rel));
  tx.remove(manifestFile(slug));
  tx.write(path.join(dir, 'index.html'), html);
  for (const [rel, body] of files) tx.write(path.join(dir, ...rel.split('/')), body);
  if (mirrorKeys.length) tx.writeJson(manifestFile(slug), { mirror: [...mirrorKeys].sort() });
  return [`${slug}/index.html`, ...[...files.keys()].map((rel) => `${slug}/${rel}`)];
}

function checkMirrorKey(key: string) {
  if (key.split('/').some((p) => p === '..' || p === '.' || p === ''))
    throw new Error(`not a valid mirror file: ${key}`);
  if (!GH_MIRROR_KEY.test(key) && !SNAPSHOT_RULES.some((x) => key.startsWith(`${x.to}/`)))
    throw new Error(`unknown mirror file ${key}`);
}

async function mirrorBytes(key: string): Promise<Buffer> {
  const gh = key.match(GH_MIRROR_KEY);
  if (gh) {
    const got = await fromGitHub(gh[1], gh[2], gh[3], gh[4]);
    if (!got.body) throw new Error(`can't download ${key} from GitHub (HTTP ${got.status})`);
    return got.body;
  }
  const rule = SNAPSHOT_RULES.find((x) => key.startsWith(`${x.to}/`));
  if (!rule) throw new Error(`unknown mirror file ${key}`);
  const got = await fromSnapshot(rule, key.slice(rule.to.length + 1));
  if (!got.body) throw new Error(`can't download ${key} from ${rule.from} (HTTP ${got.status})`);
  return got.body;
}

export type MirrorUpload = { keys: string[]; playUrl: string; extraPins?: Record<string, string> };

export async function mirrorBody(key: string, playUrl: string, extraPins: Record<string, string> = {}) {
  checkMirrorKey(key);
  const body = await mirrorBytes(key);
  if (!TEXT_EXT.test(key)) return body;
  return Buffer.from(rewriteMirrors(body.toString('utf8'), playUrl, extraPins).text, 'utf8');
}

export async function putMirror(r2: R2, target: string, body: Buffer): Promise<Uploaded> {
  const there = await r2.head(target);
  if (!there) return r2.put(target, body, MIRROR_CACHE_CONTROL);
  const differs = there.etag !== md5(body) || there.size !== body.length;
  return { key: target, bytes: there.size, verified: true, skipped: true, ...(differs ? { differs } : {}) };
}

export async function uploadGame(
  r2: R2,
  prefix: string,
  slug: string,
  files: Map<string, Buffer>,
  mirror: MirrorUpload,
  done: Uploaded[] = [],
  onFile: (count: number) => void = () => {},
): Promise<Uploaded[]> {
  for (const [rel, body] of files) onFile(done.push(await r2.put(`${prefix}${slug}/${rel}`, body)));
  for (const key of mirror.keys)
    onFile(done.push(await putMirror(r2, `${prefix}${key}`, await mirrorBody(key, mirror.playUrl, mirror.extraPins))));
  const bad = done.find((u) => !u.verified);
  if (bad) throw new Error(`the uploaded copy of ${bad.key} doesn't match`);
  return done;
}

function checkStagedSlug(slug: string, data: SiteData) {
  if (!SLUG_RE.test(slug) || RESERVED.has(slug)) throw new Error(`"${slug}" is not a game folder name`);
  const game = findGame(data, slug);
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

function readManifest(slug: string): string[] {
  const file = manifestFile(slug);
  if (!existsSync(file)) return [];
  const list = (JSON.parse(readFileSync(file, 'utf8')) as { mirror?: unknown }).mirror;
  if (!Array.isArray(list) || list.some((k) => typeof k !== 'string'))
    throw new Error(`${path.basename(file)} must be { "mirror": ["_mirror/…", …] }`);
  list.forEach(checkMirrorKey);
  return list;
}

async function uploadStagedGame(r2: R2, prefix: string, slug: string, playUrl: string): Promise<Uploaded[]> {
  const dir = path.join(STAGING, slug);
  const rels = listFiles(dir);
  if (!rels.includes('index.html')) throw new Error(`games-upload/${slug}/ has no index.html`);
  const mirrorKeys = readManifest(slug);
  const files = new Map(rels.map((rel) => [rel, readFileSync(path.join(dir, ...rel.split('/')))]));
  return uploadGame(r2, prefix, slug, files, { keys: mirrorKeys, playUrl });
}

function uploadedLine(slug: string, prefix: string, done: Uploaded[]) {
  const game = done.filter((u) => !u.key.startsWith(`${prefix}_mirror/`));
  const mirror = done.length - game.length;
  const already = done.filter((u) => u.skipped).length;
  const differ = done.filter((u) => u.differs).length;
  const differNote = differ ? `, ${differ} of them differ from ours and were left as they are` : '';
  const alreadyNote = already ? ` (${already} were already there${differNote})` : '';
  const mirrorNote = mirror ? `, ${mirror - already} mirror file(s) to ${prefix}_mirror/${alreadyNote}` : '';
  return `- ${slug}: ${game.length} file(s) to ${prefix}${slug}/${mirrorNote}`;
}

async function uploadStaged(args: string[]) {
  const bad = args.filter((a) => !a.startsWith('--r2-prefix='));
  if (bad.length) throw new Error(`unknown option ${bad[0]} (only --r2-prefix=${TEST_PREFIX}… for tests)`);
  const prefix = args.find((a) => a.startsWith('--r2-prefix='))?.slice('--r2-prefix='.length) ?? '';
  if (prefix && !prefix.startsWith(TEST_PREFIX)) throw new Error(`--r2-prefix must start with ${TEST_PREFIX}`);

  const entries = existsSync(STAGING) ? readdirSync(STAGING, { withFileTypes: true }) : [];
  const slugs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  const isManifest = (name: string) =>
    name.endsWith(MANIFEST_SUFFIX) && slugs.includes(name.slice(0, -MANIFEST_SUFFIX.length));
  const stray = entries.filter((e) => e.isFile() && !/^readme\.md$/i.test(e.name) && !isManifest(e.name));
  if (!slugs.length && !stray.length) {
    console.log('games-upload/ is empty: nothing to upload.');
    return;
  }
  const r2 = r2FromEnv();
  const data = await loadSiteData();
  const lines: string[] = [];
  const failed = stray.map((e) => `games-upload/${e.name}: doesn't belong to a game folder`);
  for (const slug of slugs) {
    try {
      checkStagedSlug(slug, data);
      const done = await uploadStagedGame(r2, prefix, slug, data.site.playUrl);
      rmSync(path.join(STAGING, slug), { recursive: true, force: true });
      rmSync(manifestFile(slug), { force: true });
      lines.push(uploadedLine(slug, prefix, done));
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
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'upload') return uploadStaged(rest);
  if (command === 'list-test') {
    const keys = await r2FromEnv().list(TEST_PREFIX);
    console.log(keys.length ? keys.join('\n') : `nothing under ${TEST_PREFIX}`);
  } else if (command === 'clean-test')
    console.log(`deleted ${await r2FromEnv().deleteTestKeys()} object(s) under ${TEST_PREFIX}`);
  else console.log('Usage: tsx scripts/ingest/r2.ts upload [--r2-prefix=_test/…] | list-test | clean-test');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main().catch((e) => {
    console.error(String(e?.message ?? e));
    process.exit(1);
  });
