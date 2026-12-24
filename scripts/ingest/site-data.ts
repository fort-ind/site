import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readOwnOrigin, type OwnOriginConfig } from '../game-origin/lib.ts';
import { readHostedIndex, type HostedIndex } from '../normalize-games/hosted.ts';
import type { GameData } from '../../src/lib/game-schema.ts';
import { pageFiles, redirects } from '../../src/lib/page-files.ts';

export const ROOT = process.cwd();
export const GAMES_DIR = path.join(ROOT, 'src', 'content', 'games');
export const INBOX = path.join(ROOT, 'games-inbox');
export const INBOX_DONE = path.join(INBOX, 'done');
export const WORK = path.join(ROOT, '.ingest');
export const PUBLIC_DIR = path.join(ROOT, 'public');
const EMULATORS_DIR = path.join(ROOT, 'src', 'content', 'emulators');
const DATA_DIR = path.join(ROOT, 'src', 'data');

export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function relPath(file: string): string {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

export function splitNames(text: string): string[] {
  return text
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

export function listFiles(dir: string, base = dir, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(abs, base, out);
    else out.push(path.relative(base, abs).replace(/\\/g, '/'));
  }
  return out;
}

export type Site = { siteUrl: string; playUrl: string };
export type GameFile = { id: string; file: string; data: GameData };
export type EmulatorFile = {
  id: string;
  file: string;
  data: { title: string; aliases?: string[]; slug?: string; path?: string; embed: { type: string; src: string } };
};

export type SiteData = {
  site: Site;
  games: GameFile[];
  emulators: EmulatorFile[];
  pagePaths: Set<string>;
  ownOrigin: OwnOriginConfig;
  hosted: HostedIndex;
};

function readJsonFile<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

function readEntries<T>(dir: string) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ id: f.replace(/\.json$/, ''), file: path.join(dir, f), data: readJsonFile<T>(path.join(dir, f)) }));
}

export async function loadSiteData(): Promise<SiteData> {
  return {
    site: readJsonFile<Site>(path.join(DATA_DIR, 'site.json')),
    games: readEntries<GameData>(GAMES_DIR),
    emulators: readEntries<EmulatorFile['data']>(EMULATORS_DIR),
    pagePaths: new Set([...pageFiles(ROOT).map((p) => p.path), ...redirects.map((r) => r.from)]),
    ownOrigin: readOwnOrigin(),
    hosted: await readHostedIndex(),
  };
}

export function entrySlug(entry: { id: string; data: { slug?: string } }): string {
  return entry.data.slug ?? entry.id;
}

export function findGame(data: SiteData, slug: string): GameFile | null {
  return data.games.find((g) => entrySlug(g) === slug) ?? null;
}

export function takenSlugs(data: SiteData): Set<string> {
  return new Set([
    ...data.games.map(entrySlug),
    ...data.emulators.map(entrySlug),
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

export function takenNames(data: SiteData): { slugs: Set<string>; paths: Set<string> } {
  return { slugs: takenSlugs(data), paths: takenPaths(data) };
}

export class Tx {
  private before = new Map<string, Buffer | null>();

  remember(file: string) {
    const abs = path.resolve(file);
    if (!this.before.has(abs)) this.before.set(abs, existsSync(abs) ? readFileSync(abs) : null);
  }

  write(file: string, content: string | Buffer) {
    this.remember(file);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  writeJson(file: string, data: unknown) {
    this.write(file, JSON.stringify(data, null, 2) + '\n');
  }

  remove(file: string) {
    this.remember(file);
    rmSync(file, { force: true });
  }

  include(step: Tx) {
    for (const [file, content] of step.before) if (!this.before.has(file)) this.before.set(file, content);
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
  }
}

function removeEmptyDirs(dir: string) {
  while (dir.startsWith(ROOT) && dir !== ROOT && existsSync(dir) && readdirSync(dir).length === 0) {
    rmSync(dir, { recursive: true });
    dir = path.dirname(dir);
  }
}
