import { existsSync, readdirSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readOwnOrigin, type OwnOriginConfig } from '../game-origin/lib.ts';
import { readHostedIndex, type HostedIndex } from '../normalize-games/hosted.ts';
import type { GameData } from '../../src/lib/game-schema.ts';

export const ROOT = process.cwd();
export const GAMES_DIR = path.join(ROOT, 'src', 'content', 'games');
export const EMU_DIR = path.join(ROOT, 'src', 'content', 'emulators');
export const INBOX = path.join(ROOT, 'games-inbox');
export const INBOX_DONE = path.join(INBOX, 'done');
export const WORK = path.join(ROOT, '.ingest');

export type Site = { siteUrl: string; playUrl: string };
export type GameFile = { id: string; file: string; data: GameData };
export type EmulatorFile = {
  id: string;
  file: string;
  data: { title: string; slug?: string; path?: string; embed: { type: string; src: string } };
};

export type SiteData = {
  site: Site;
  games: GameFile[];
  emulators: EmulatorFile[];
  pagePaths: Set<string>;
  navCategories: Set<string>;
  ownOrigin: OwnOriginConfig;
  hosted: HostedIndex;
};

function readJsonFile<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

function readDir<T>(dir: string) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ id: f.replace(/\.json$/, ''), file: path.join(dir, f), data: readJsonFile<T>(path.join(dir, f)) }));
}

type NavItem = { kind: string; category?: string; children?: NavItem[] };

function navCategories(items: NavItem[], out = new Set<string>()) {
  for (const i of items) {
    if (i.kind === 'games' && i.category) out.add(i.category);
    navCategories(i.children ?? [], out);
  }
  return out;
}

export async function loadSiteData(): Promise<SiteData> {
  const pages = readJsonFile<{ pages: { path: string }[] }>(path.join(ROOT, 'src', 'data', 'pages.json')).pages;
  const nav = readJsonFile<{ items: NavItem[] }>(path.join(ROOT, 'src', 'data', 'nav.json'));
  return {
    site: readJsonFile<Site>(path.join(ROOT, 'src', 'data', 'site.json')),
    games: readDir<GameData>(GAMES_DIR),
    emulators: readDir<EmulatorFile['data']>(EMU_DIR),
    pagePaths: new Set(pages.map((p) => p.path)),
    navCategories: navCategories(nav.items),
    ownOrigin: readOwnOrigin(),
    hosted: await readHostedIndex(),
  };
}

export function gameSlug(g: GameFile) {
  return g.data.slug ?? g.id;
}

export function takenSlugs(data: SiteData): Set<string> {
  return new Set([
    ...data.games.map(gameSlug),
    ...data.emulators.map((e) => e.data.slug ?? e.id),
    ...Object.keys(data.ownOrigin.games),
    ...Object.keys(data.hosted.games).map((k) => k.split('/').pop()!),
  ]);
}

export function takenPaths(data: SiteData): Set<string> {
  return new Set([
    ...data.pagePaths,
    ...data.games.map((g) => g.data.path).filter((p): p is string => !!p),
    ...data.emulators.map((e) => e.data.path).filter((p): p is string => !!p),
  ]);
}

export class Tx {
  private before = new Map<string, Buffer | null>();
  readonly touched = new Set<string>();

  remember(file: string) {
    const abs = path.resolve(file);
    if (!this.before.has(abs)) this.before.set(abs, existsSync(abs) ? readFileSync(abs) : null);
    this.touched.add(abs);
  }

  write(file: string, content: string | Buffer) {
    this.remember(file);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  remove(file: string) {
    this.remember(file);
    rmSync(file, { force: true });
  }

  writeJson(file: string, data: unknown) {
    this.write(file, JSON.stringify(data, null, 2) + '\n');
  }

  revert() {
    for (const [file, content] of this.before) {
      if (content === null) {
        rmSync(file, { force: true });
        removeEmptyDirs(path.dirname(file));
      } else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
    }
    this.before.clear();
    this.touched.clear();
  }
}

function removeEmptyDirs(dir: string) {
  const stop = process.cwd();
  while (dir.startsWith(stop) && dir !== stop && existsSync(dir) && readdirSync(dir).length === 0) {
    rmSync(dir, { recursive: true });
    dir = path.dirname(dir);
  }
}
