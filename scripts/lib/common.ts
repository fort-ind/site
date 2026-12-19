import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { CATEGORY_FOLDER } from '../../src/lib/categories.ts';

export const ROOT = process.cwd();
export const MIRROR = 'https://www.fortind.live';
export const SCRAPE = path.join(ROOT, 'scrape');
export const RAW = path.resolve(process.env.FORTIND_RAW ?? path.join(SCRAPE, 'raw'));
export const RAW_PAGES = path.join(RAW, 'pages');
export const PARSED = path.resolve(process.env.FORTIND_PARSED ?? path.join(SCRAPE, 'parsed'));
export const CACHE = path.join(SCRAPE, 'cache');
const ARCHIVE_PATH_FILE = path.join(SCRAPE, 'archive-path.txt');
export const ARCHIVE_DIR =
  process.env.FORTIND_ARCHIVE ?? (existsSync(ARCHIVE_PATH_FILE) ? readFileSync(ARCHIVE_PATH_FILE, 'utf8').trim() : '');
export function requireArchiveDir() {
  if (!ARCHIVE_DIR)
    throw new Error('Set the game archive folder: FORTIND_ARCHIVE env var, or put the path in scrape/archive-path.txt');
  return ARCHIVE_DIR;
}

export const SITE_HOSTS = new Set(['fortind.live', 'www.fortind.live', 'fort1nd.com', 'www.fort1nd.com']);

export const CATEGORY_BY_SEGMENT: Record<string, string> = Object.fromEntries(
  Object.entries(CATEGORY_FOLDER).map(([category, folder]) => [folder, category]),
);

export function toSlug(seg: string): string {
  return seg
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const sha1 = (s: string | Buffer) => createHash('sha1').update(s).digest('hex');

export async function exists(p: string) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function writeJson(file: string, data: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export async function readJson<T = any>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

export async function readJsonOr<T>(file: string, fallback: T): Promise<T> {
  return (await exists(file)) ? readJson<T>(file) : fallback;
}

export function unwrapGoogleRedirect(href: string): string {
  try {
    const u = new URL(href);
    if (/(^|\.)google\.[a-z.]+$/.test(u.hostname) && u.pathname === '/url') {
      const q = u.searchParams.get('q') ?? u.searchParams.get('url');
      if (q) return q;
    }
  } catch {}
  return href;
}

export function sitePath(href: string, base = MIRROR + '/'): string | null {
  let u: URL;
  try {
    u = new URL(unwrapGoogleRedirect(href), base);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (!SITE_HOSTS.has(u.hostname.toLowerCase())) return null;
  return normPath(u.pathname);
}

export function normPath(p: string): string {
  let out = decodeURI(p).replace(/\/{2,}/g, '/');
  if (out.length > 1) out = out.replace(/\/+$/, '');
  return out || '/';
}

export function pathKey(p: string): string {
  if (p === '/') return '_root';
  return p
    .replace(/^\//, '')
    .replace(/\//g, '__')
    .replace(/[<>:"|?*]/g, '_');
}

export function pageDir(p: string) {
  return path.join(RAW_PAGES, pathKey(p));
}

export function mirrorUrl(p: string) {
  return MIRROR + (p.startsWith('/') ? p : '/' + p);
}

export async function readSitemapPaths(): Promise<{ paths: string[]; sources: Record<string, string[]> }> {
  const ref = path.join(SCRAPE, 'reference');
  const candidates = [
    path.join(ref, 'sitemap.txt'),
    path.join(ref, 'sitemaps', 'urllist.txt'),
    path.join(ref, 'sitemaps', 'sitemap.xml'),
  ];
  const sources: Record<string, string[]> = {};
  const all = new Set<string>();
  for (const file of candidates) {
    if (!(await exists(file))) continue;
    const text = await readFile(file, 'utf8');
    let entries: string[];
    if (file.endsWith('.xml')) {
      entries = [...text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
    } else {
      entries = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
    }
    const paths = entries.map((e) => (e.startsWith('/') ? normPath(e) : sitePath(e))).filter((p): p is string => !!p);
    sources[path.relative(ROOT, file).replace(/\\/g, '/')] = paths;
    paths.forEach((p) => all.add(p));
  }
  return { paths: [...all], sources };
}

export function log(...args: unknown[]) {
  const t = new Date().toISOString().slice(11, 19);
  console.log(`[${t}]`, ...args);
}

export function flags(argv = process.argv.slice(2)) {
  const out: Record<string, string | boolean> = {};
  for (const a of argv) {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) out[m[1]] = m[2] ?? true;
  }
  return out;
}
