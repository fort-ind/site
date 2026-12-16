import { getCollection } from 'astro:content';
import navJson from '../data/nav.json';
import site from '../data/site.json';
import ownOrigins from '../../workers/game-origin/games.json';
import { builtPages, type PageRecord } from './pages';
import { nest, type NavNode } from './nav';
import { emulatorPath, gamePath, gameSlug, type EmulatorEntry, type GameEntry } from './games';
import type { EmbedData } from './sections';

export interface SearchInfo {
  category?: string;
  popularLabel?: string;
  aliases?: string[];
  description?: string;
  thumbnail?: string;
}

export type Route =
  | { path: string; kind: 'content'; page: PageRecord; search?: SearchInfo }
  | { path: string; kind: 'embed'; title: string; embed: EmbedData; footer: boolean; search?: SearchInfo }
  | { path: string; kind: 'category'; title: string; games: NavNode[] };

interface NavItem {
  label: string;
  kind: string;
  category?: string;
  children?: NavItem[];
}

type EmbedEntry = {
  slug: string;
  file: string;
  path: string;
  title: string;
  embed: EmbedData;
  footer: boolean;
  search?: SearchInfo;
};

function fail(message: string): never {
  throw new Error(message);
}

const gameFile = (g: GameEntry) => `src/content/games/${g.id}.json`;
const emulatorFile = (e: EmulatorEntry) => `src/content/emulators/${e.id}.json`;

function gameSearch({ data }: GameEntry): SearchInfo {
  const { category, popularLabel, aliases, description, thumbnail } = data;
  return { category, popularLabel, aliases, description, thumbnail };
}

function emulatorSearch({ data }: EmulatorEntry): SearchInfo {
  return { category: 'emulators', aliases: data.aliases, description: data.description };
}

function embedEntries(games: GameEntry[], emulators: EmulatorEntry[]): EmbedEntry[] {
  const entry = (g: GameEntry | EmulatorEntry, file: string, path: string, search: SearchInfo): EmbedEntry => ({
    slug: gameSlug(g),
    file,
    path,
    title: g.data.title,
    embed: g.data.embed,
    footer: g.data.footer ?? false,
    search: g.data.hidden ? undefined : search,
  });
  return [
    ...games.map((g) => entry(g, gameFile(g), gamePath(g), gameSearch(g))),
    ...emulators.map((e) => entry(e, emulatorFile(e), emulatorPath(e), emulatorSearch(e))),
  ];
}

function navGroups(items: NavItem[]): NavItem[] {
  return items.flatMap((i) => (i.kind === 'games' ? [i] : navGroups(i.children ?? [])));
}

function checkOrigins(entries: EmbedEntry[]) {
  const domain = new URL(site.playUrl).hostname.replace(/^play\./, '');
  const keys = Object.keys((ownOrigins as { games: Record<string, unknown> }).games);
  for (const key of keys) {
    const entry =
      entries.find((e) => e.slug === key) ??
      fail(`workers/game-origin/games.json lists "${key}", but no game or emulator has that slug`);
    if (new URL(entry.embed.src).origin !== `https://play-${key}.${domain}`)
      fail(
        `${entry.file}: "${key}" is served on its own origin, so embed.src must start with https://play-${key}.${domain}/ (found ${entry.embed.src})`,
      );
  }
  for (const e of entries) {
    const host = new URL(e.embed.src).hostname;
    if (host.startsWith('play-') && host.endsWith(`.${domain}`) && !keys.includes(e.slug))
      fail(`${e.file}: embed.src uses ${host}, but "${e.slug}" is not in workers/game-origin/games.json`);
  }
}

function checkNoGameCodeOnSite(entries: EmbedEntry[]) {
  for (const { file, embed } of entries)
    if (embed.type === 'rom' || embed.type === 'html')
      fail(
        `${file}: embed type "${embed.type}" isn't served from the site (no game code runs on the site itself). Run pnpm add-game ${file} to host this on the play subdomain.`,
      );
}

function checkListed(games: GameEntry[], groups: NavItem[]) {
  for (const g of games)
    if (!g.data.hidden && !groups.some((n) => n.category === g.data.category))
      fail(
        `${gameFile(g)}: category "${g.data.category}" has no section in src/data/nav.json, so the game would not be listed`,
      );
}

function pageRoutes(): Route[] {
  return builtPages()
    .filter((page) => page.path !== '/' && page.path !== '/404')
    .map((page): Route =>
      page.kind === 'full-embed'
        ? {
            path: page.path,
            kind: 'embed',
            title: page.title ?? '',
            embed: page.embed!,
            footer: page.footer ?? false,
            search: page.hidden ? undefined : {},
          }
        : { path: page.path, kind: 'content', page, search: page.hidden ? undefined : { category: 'pages' } },
    );
}

function categoryRoute(group: NavItem, games: GameEntry[]): Route {
  const inCategory = games.filter((g) => g.data.category === group.category);
  const folders = [...new Set(inCategory.map((g) => gamePath(g).split('/').slice(0, 3).join('/')))];
  if (folders.length !== 1)
    fail(
      `category "${group.category}" has games in ${folders.length ? folders.join(', ') : 'no folder'}; expected one /games/<folder>`,
    );
  const listed = inCategory.filter((g) => !g.data.hidden);
  return {
    path: folders[0],
    kind: 'category',
    title: group.label,
    games: nest(
      listed.map((g) => ({ label: g.data.title, path: gamePath(g), order: g.data.order ?? Number.MAX_SAFE_INTEGER })),
    ),
  };
}

function checkUnique(routes: Route[]) {
  const seen = new Map<string, Route>();
  for (const r of routes) {
    const prev = seen.get(r.path);
    if (prev) fail(`two pages want the path ${r.path} (${prev.kind} and ${r.kind})`);
    seen.set(r.path, r);
  }
}

async function build(): Promise<Route[]> {
  const games = await getCollection('games');
  const emulators = await getCollection('emulators');
  const entries = embedEntries(games, emulators);
  const groups = navGroups((navJson as { items: NavItem[] }).items);
  checkOrigins(entries);
  checkNoGameCodeOnSite(entries);
  checkListed(games, groups);

  const routes: Route[] = [
    ...pageRoutes(),
    ...entries.map(({ path, title, embed, footer, search }): Route => ({
      path,
      kind: 'embed',
      title,
      embed,
      footer,
      search,
    })),
    ...groups.map((group) => categoryRoute(group, games)),
  ];
  checkUnique(routes);
  return routes;
}

let cached: Promise<Route[]> | undefined;

export function getRoutes(): Promise<Route[]> {
  cached ??= build();
  return cached;
}
