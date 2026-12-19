import { getCollection, type CollectionEntry } from 'astro:content';
import { defaultGamePath } from './categories';

export type GameEntry = CollectionEntry<'games'>;
export type EmulatorEntry = CollectionEntry<'emulators'>;
export type Spotlight = { title: string; path: string; thumbnail?: string; description?: string };

export function gameSlug(g: GameEntry | EmulatorEntry): string {
  return g.data.slug ?? g.id;
}

export function gamePath(g: GameEntry): string {
  return g.data.path ?? defaultGamePath(g.data.category, gameSlug(g));
}

export function emulatorPath(e: EmulatorEntry): string {
  return e.data.path ?? `/emulators/${gameSlug(e)}`;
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

export async function spotlightGame(): Promise<Spotlight | null> {
  const [g] = await listedGames((g) => !!g.data.featured);
  if (!g) return null;
  return { title: g.data.title, path: gamePath(g), thumbnail: g.data.thumbnail, description: g.data.description };
}

export function spotlightBlocks(game: Spotlight) {
  return [
    {
      type: 'text' as const,
      html: `<h1 style="text-align: left"><a href="${game.path}" style="font-weight: 300">${escapeHtml(game.title)}</a></h1>`,
    },
    ...(game.description
      ? [
          {
            type: 'text' as const,
            html: `<p style="text-align: left"><span style="font-weight: 300">${escapeHtml(game.description)}</span></p>`,
          },
        ]
      : []),
  ];
}
