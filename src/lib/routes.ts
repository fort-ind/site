import { getCollection } from 'astro:content';
import navJson from '../data/nav.json';
import site from '../data/site.json';
import ownOrigins from '../../workers/game-origin/games.json';
import { builtPages, type PageRecord } from './pages';
import { nest, type NavNode } from './nav';
import { emulatorPath, gamePath, gameSlug } from './games';
import type { EmbedData } from './sections';

export type Route =
  | { path: string; kind: 'content'; page: PageRecord }
  | { path: string; kind: 'embed'; title: string; embed: EmbedData; footer: boolean }
  | { path: string; kind: 'category'; title: string; games: NavNode[] };

interface NavItem {
  label: string;
  kind: string;
  category?: string;
  children?: NavItem[];
}

function fail(message: string): never {
  throw new Error(message);
}

function navGroups(items: NavItem[]): NavItem[] {
  return items.flatMap((i) => (i.kind === 'games' ? [i] : navGroups(i.children ?? [])));
}

function checkOrigins(entries: { slug: string; src: string; file: string }[]) {
  const domain = new URL(site.playUrl).hostname.replace(/^play\./, '');
  const keys = Object.keys((ownOrigins as { games: Record<string, unknown> }).games);
  for (const key of keys) {
    const entry =
      entries.find((e) => e.slug === key) ??
      fail(`workers/game-origin/games.json lists "${key}", but no game or emulator has that slug`);
    const origin = new URL(entry.src).origin;
    if (origin !== `https://play-${key}.${domain}`)
      fail(
        `${entry.file}: "${key}" is served on its own origin, so embed.src must start with https://play-${key}.${domain}/ (found ${entry.src})`,
      );
  }
  for (const e of entries) {
    const host = new URL(e.src).hostname;
    if (host.startsWith('play-') && host.endsWith(`.${domain}`) && !keys.includes(e.slug))
      fail(`${e.file}: embed.src uses ${host}, but "${e.slug}" is not in workers/game-origin/games.json`);
  }
}

let cached: Promise<Route[]> | undefined;

async function build(): Promise<Route[]> {
  const games = await getCollection('games');
  const emulators = await getCollection('emulators');
  const gameFile = (id: string) => `src/content/games/${id}.json`;
  const emulatorFile = (id: string) => `src/content/emulators/${id}.json`;
  checkOrigins([
    ...games.map((g) => ({ slug: gameSlug(g), src: g.data.embed.src, file: gameFile(g.id) })),
    ...emulators.map((e) => ({ slug: gameSlug(e), src: e.data.embed.src, file: emulatorFile(e.id) })),
  ]);
  for (const [file, embed] of [
    ...games.map((g) => [gameFile(g.id), g.data.embed] as const),
    ...emulators.map((e) => [emulatorFile(e.id), e.data.embed] as const),
  ])
    if (embed.type === 'rom' || embed.type === 'html')
      fail(
        `${file}: embed type "${embed.type}" isn't served from the site (no game code runs on the site itself). Run pnpm add-game ${file} to host this on the play subdomain.`,
      );
  const groups = navGroups((navJson as { items: NavItem[] }).items);
  for (const g of games)
    if (!g.data.hidden && !groups.some((n) => n.category === g.data.category))
      fail(
        `${gameFile(g.id)}: category "${g.data.category}" has no section in src/data/nav.json, so the game would not be listed`,
      );

  const routes: Route[] = [];
  for (const page of builtPages()) {
    if (page.path === '/' || page.path === '/404') continue;
    if (page.kind === 'full-embed')
      routes.push({
        path: page.path,
        kind: 'embed',
        title: page.title ?? '',
        embed: page.embed!,
        footer: page.footer ?? false,
      });
    else routes.push({ path: page.path, kind: 'content', page });
  }
  for (const g of games)
    routes.push({
      path: gamePath(g),
      kind: 'embed',
      title: g.data.title,
      embed: g.data.embed,
      footer: g.data.footer ?? false,
    });
  for (const e of emulators)
    routes.push({
      path: emulatorPath(e),
      kind: 'embed',
      title: e.data.title,
      embed: e.data.embed,
      footer: e.data.footer ?? false,
    });

  for (const group of groups) {
    const inCategory = games.filter((g) => g.data.category === group.category);
    const folders = [...new Set(inCategory.map((g) => gamePath(g).split('/').slice(0, 3).join('/')))];
    if (folders.length !== 1)
      fail(
        `category "${group.category}" has games in ${folders.length ? folders.join(', ') : 'no folder'}; expected one /games/<folder>`,
      );
    const listed = inCategory.filter((g) => !g.data.hidden);
    routes.push({
      path: folders[0],
      kind: 'category',
      title: group.label,
      games: nest(
        listed.map((g) => ({
          label: g.data.title,
          path: gamePath(g),
          order: g.data.order ?? Number.MAX_SAFE_INTEGER,
        })),
      ),
    });
  }

  const seen = new Map<string, Route>();
  for (const r of routes) {
    const prev = seen.get(r.path);
    if (prev) fail(`two pages want the path ${r.path} (${prev.kind} and ${r.kind})`);
    seen.set(r.path, r);
  }
  return routes;
}

export function getRoutes(): Promise<Route[]> {
  cached ??= build();
  return cached;
}
