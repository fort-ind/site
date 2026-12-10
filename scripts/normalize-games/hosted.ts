import { readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractRefs, ugsConfig, clashNames, classify, type StorageUse } from '../lib/wrapper.ts';
import { existsSync } from 'node:fs';
import { ARCHIVE_DIR, ROOT, SCRAPE, log, readJson, requireArchiveDir } from '../lib/common.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HOSTED_INDEX = path.join(HERE, 'hosted-games.json');

export type HostedEntry = {
  path: string;
  origin: 'shared' | 'own';
  kind: string;
  variant: string;
  storage: string[];
  assets: string[];
};

export type HostedIndex = { games: Record<string, HostedEntry> };

const SIGNAL_KINDS = new Set(['swf', 'rom', 'unity', 'fetch', 'base']);
const GENERIC = /ruffle|emulatorjs|\/emu@|jquery|cdn\.emulatorjs\.org|\/data\/?$/i;

export function normUrl(u: string) {
  return u
    .split('#')[0]
    .split('?')[0]
    .replace(/^https?:\/\//i, '')
    .replace(/^\/\//, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function signalAssets(html: string): string[] {
  const out = new Set<string>();
  for (const r of extractRefs(html)) {
    if (!SIGNAL_KINDS.has(r.kind) || !r.url || !/^(https?:)?\/\//i.test(r.url)) continue;
    if (GENERIC.test(r.url)) continue;
    out.add(normUrl(r.url));
  }
  const ugs = ugsConfig(html);
  if (ugs?.url && /^(https?:)?\/\//i.test(ugs.url)) out.add(normUrl(ugs.url));
  return [...out].sort();
}

export async function readHostedIndex(): Promise<HostedIndex> {
  return JSON.parse(await readFile(HOSTED_INDEX, 'utf8')) as HostedIndex;
}

export async function writeHostedIndex(index: HostedIndex) {
  const games = Object.fromEntries(Object.entries(index.games).sort(([a], [b]) => a.localeCompare(b)));
  await writeFile(HOSTED_INDEX, JSON.stringify({ games }, null, 2) + '\n', 'utf8');
}

type PlanItem = {
  path: string;
  slug: string;
  target: string;
  origin: string;
  source: { type: 'archive' | 'embed-code'; file: string };
};

async function main() {
  requireArchiveDir();
  const plan = await readJson<{ items: PlanItem[] }>(path.join(SCRAPE, 'hosting-plan.json'));
  const storage = await readJson<{ files: Record<string, StorageUse[]> }>(path.join(SCRAPE, 'storage-usage.json'));
  const codes = await readJson<{ path: string; index: number; file: string }[]>(
    path.join(SCRAPE, 'parsed', 'embed-codes.json'),
  );
  const games: Record<string, HostedEntry> = {};
  for (const item of plan.items) {
    const key = item.target.replace(/\/index\.html$/, '');
    let file: string;
    let id: string;
    if (item.source.type === 'archive') {
      file = path.join(ARCHIVE_DIR, item.source.file);
      id = `archive:${item.source.file}`;
    } else {
      file = path.join(ROOT, item.source.file);
      const base = path.basename(item.source.file);
      const code = codes.find((c) => c.file === base);
      if (!code) throw new Error(`no embed-codes.json entry for ${item.source.file}`);
      id = `embed:${code.path}#${code.index}`;
    }
    const html = await readFile(file, 'utf8');
    const cl = classify(html);
    const uses = storage.files[id];
    if (!uses) throw new Error(`no storage scan for ${id} (run pnpm tsx scripts/scrape/scan-deps.ts)`);
    games[key] = {
      path: item.path,
      origin: item.origin === 'shared' ? 'shared' : 'own',
      kind: cl.kind,
      variant: cl.variant,
      storage: clashNames(uses),
      assets: signalAssets(html),
    };
  }
  const gamesDir = path.join(ROOT, 'src', 'content', 'games');
  const addedPaths = new Set<string>();
  for (const f of (await readdir(gamesDir)).filter((x) => x.endsWith('.json'))) {
    const g = JSON.parse(await readFile(path.join(gamesDir, f), 'utf8'));
    if (g.added && g.path) addedPaths.add(g.path);
  }
  let kept = 0;
  if (existsSync(HOSTED_INDEX))
    for (const [key, entry] of Object.entries((await readHostedIndex()).games))
      if (!games[key] && addedPaths.has(entry.path)) {
        games[key] = entry;
        kept++;
      }
  await writeHostedIndex({ games });
  log(
    `${path.relative(ROOT, HOSTED_INDEX)}: ${Object.keys(games).length} hosted games (${kept} added with pnpm add-game kept!)`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
