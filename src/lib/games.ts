import { getCollection, type CollectionEntry } from 'astro:content';
import { defaultGamePath } from './categories';

export type GameEntry = CollectionEntry<'games'>;
export type EmulatorEntry = CollectionEntry<'emulators'>;

export function gameSlug(entry: GameEntry | EmulatorEntry): string {
  return entry.data.slug ?? entry.id;
}

export function gamePath(g: GameEntry): string {
  return g.data.path ?? defaultGamePath(g.data.category, gameSlug(g));
}

export function entryPath(entry: GameEntry | EmulatorEntry): string {
  return entry.collection === 'games' ? gamePath(entry) : (entry.data.path ?? `/emulators/${gameSlug(entry)}`);
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function newestFirst(a: GameEntry, b: GameEntry) {
  return (b.data.added ?? '').localeCompare(a.data.added ?? '') || a.data.title.localeCompare(b.data.title);
}

async function listedGames(include: (g: GameEntry) => boolean): Promise<GameEntry[]> {
  return (await getCollection('games', (g) => !g.data.hidden && include(g))).sort(newestFirst);
}

export async function newGames(since = '', until?: string): Promise<string> {
  const games = await listedGames(
    ({ data: { added } }) => !!added && added >= since && (until === undefined || added < until),
  );
  return games.map((g) => `<p>added <a href="${gamePath(g)}">${escapeHtml(g.data.title)}</a></p>`).join('');
}

export async function popularGames(): Promise<GameEntry[]> {
  const games = await listedGames((g) => g.data.popular !== undefined);
  return games.sort((a, b) => a.data.popular! - b.data.popular! || a.data.title.localeCompare(b.data.title));
}

export async function featuredGame(): Promise<GameEntry | undefined> {
  const [newest] = await listedGames((g) => !!g.data.featured);
  return newest;
}
