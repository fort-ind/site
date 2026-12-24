import { getCollection } from 'astro:content';
import site from '../data/site.json';
import ownOrigins from '../../workers/game-origin/games.json';
import { entryPath, gamePath, gameSlug, type EmulatorEntry, type GameEntry } from './games';
import type { EmbedData } from './game-schema';
import { entryTree, navItems, type NavItem, type NavNode } from './nav';
import { pageFiles, redirects } from './page-files';

export interface SearchInfo {
  category?: string;
  popularLabel?: string;
  aliases?: string[];
  description?: string;
  thumbnail?: string;
}

type EmbedRoute = {
  kind: 'embed';
  path: string;
  title: string;
  embed: EmbedData;
  footer: boolean;
  hidden: boolean;
  search: SearchInfo;
};
type CategoryRoute = { kind: 'category'; path: string; title: string; games: NavNode[] };

export type Route = EmbedRoute | CategoryRoute;

type Entry = GameEntry | EmulatorEntry;

function fail(message: string): never {
  throw new Error(message);
}

const fileOf = (entry: Entry) => `src/content/${entry.collection}/${entry.id}.json`;

function searchInfo(entry: Entry): SearchInfo {
  if (entry.collection === 'emulators')
    return { category: 'emulators', aliases: entry.data.aliases, description: entry.data.description };
  const { category, popularLabel, aliases, description, thumbnail } = entry.data;
  return { category, popularLabel, aliases, description, thumbnail };
}

function embedRoute(entry: Entry): EmbedRoute {
  const { title, embed, footer = false, hidden = false } = entry.data;
  return { kind: 'embed', path: entryPath(entry), title, embed, footer, hidden, search: searchInfo(entry) };
}

function categoryRoute(group: NavItem, games: GameEntry[]): CategoryRoute {
  const inCategory = games.filter((g) => g.data.category === group.category);
  const folders = [...new Set(inCategory.map((g) => gamePath(g).split('/').slice(0, 3).join('/')))];
  if (folders.length !== 1)
    fail(
      `category "${group.category}" has games in ${folders.length ? folders.join(', ') : 'no folder'}; expected one /games/<folder>`,
    );
  const listed = inCategory.filter((g) => !g.data.hidden);
  return { kind: 'category', path: folders[0], title: group.label, games: entryTree(listed) };
}

function checkOrigins(entries: Entry[]) {
  const domain = new URL(site.playUrl).hostname.replace(/^play\./, '');
  const keys = Object.keys(ownOrigins.games);
  for (const key of keys) {
    const entry =
      entries.find((e) => gameSlug(e) === key) ??
      fail(`workers/game-origin/games.json lists "${key}", but no game or emulator has that slug`);
    const { src } = entry.data.embed;
    if (new URL(src).origin !== `https://play-${key}.${domain}`)
      fail(
        `${fileOf(entry)}: "${key}" is served on its own origin, so embed.src must start with https://play-${key}.${domain}/ (found ${src})`,
      );
  }
  for (const entry of entries) {
    const host = new URL(entry.data.embed.src).hostname;
    if (host.startsWith('play-') && host.endsWith(`.${domain}`) && !keys.includes(gameSlug(entry)))
      fail(
        `${fileOf(entry)}: embed.src uses ${host}, but "${gameSlug(entry)}" is not in workers/game-origin/games.json`,
      );
  }
}

function checkNoGameCodeOnSite(entries: Entry[]) {
  for (const entry of entries) {
    const { type } = entry.data.embed;
    if (type === 'rom' || type === 'html')
      fail(
        `${fileOf(entry)}: embed type "${type}" isn't served from the site (no game code runs on the site itself). Run pnpm add-game ${fileOf(entry)} to host this on the play subdomain.`,
      );
  }
}

function checkListed(games: GameEntry[], groups: NavItem[]) {
  for (const g of games)
    if (!g.data.hidden && !groups.some((n) => n.category === g.data.category))
      fail(
        `${fileOf(g)}: category "${g.data.category}" has no section in src/data/nav.json, so the game would not be listed`,
      );
}

function checkUnique(routes: Route[]) {
  const wanted = [
    ...pageFiles().map(({ path, file }) => [path, file]),
    ...redirects.map(({ from }) => [from, 'src/data/redirects.json']),
    ...routes.map(({ path, title }) => [path, `"${title}"`]),
  ];
  const taken = new Map<string, string>();
  for (const [path, name] of wanted) {
    if (taken.has(path)) fail(`two pages want the path ${path} (${taken.get(path)} and ${name})`);
    taken.set(path, name);
  }
}

function gameGroups(items: NavItem[]): NavItem[] {
  return items.flatMap((i) => (i.kind === 'games' ? [i] : gameGroups(i.children ?? [])));
}

async function build(): Promise<Route[]> {
  const games = await getCollection('games');
  const entries: Entry[] = [...games, ...(await getCollection('emulators'))];
  const groups = gameGroups(navItems);
  checkOrigins(entries);
  checkNoGameCodeOnSite(entries);
  checkListed(games, groups);

  const routes = [...entries.map(embedRoute), ...groups.map((group) => categoryRoute(group, games))];
  checkUnique(routes);
  return routes;
}

let cached: Promise<Route[]> | undefined;

export function getRoutes(): Promise<Route[]> {
  cached ??= build();
  return cached;
}
