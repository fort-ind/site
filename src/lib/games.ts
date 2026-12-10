import { getCollection, type CollectionEntry } from 'astro:content';
import { defaultGamePath } from './categories';

export type GameEntry = CollectionEntry<'games'>;
export type EmulatorEntry = CollectionEntry<'emulators'>;

export function gameSlug(g: GameEntry | EmulatorEntry): string {
  return g.data.slug ?? g.id;
}

export function gamePath(g: GameEntry): string {
  return g.data.path ?? defaultGamePath(g.data.category, gameSlug(g));
}

export function emulatorPath(e: EmulatorEntry): string {
  return e.data.path ?? `/emulators/${gameSlug(e)}`;
}

function byNewest(a: GameEntry, b: GameEntry) {
  return b.data.added!.localeCompare(a.data.added!) || a.data.title.localeCompare(b.data.title);
}

export async function newGames(): Promise<GameEntry[]> {
  return (await getCollection('games', ({ data }) => !!data.added && !data.hidden)).sort(byNewest);
}

export async function featuredGame(): Promise<GameEntry | null> {
  const featured = await getCollection('games', ({ data }) => !!data.featured && !data.hidden);
  return (
    featured.sort((a, b) =>
      a.data.added && b.data.added ? byNewest(a, b) : a.data.added ? -1 : b.data.added ? 1 : 0,
    )[0] ?? null
  );
}

export const NEW_GAMES_MARKER = '<new-games></new-games>';

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export async function withNewGames(html: string): Promise<string> {
  if (!html.includes(NEW_GAMES_MARKER)) return html;
  const lines = (await newGames()).map((g) => `<p>added <a href="${gamePath(g)}">${escapeHtml(g.data.title)}</a></p>`);
  return html.replace(NEW_GAMES_MARKER, lines.join(''));
}

export async function spotlightGame(): Promise<{
  title: string;
  path: string;
  thumbnail?: string;
  description?: string;
} | null> {
  const g = await featuredGame();
  if (!g) return null;
  return { title: g.data.title, path: gamePath(g), thumbnail: g.data.thumbnail, description: g.data.description };
}

export function spotlightBlocks(game: { title: string; path: string; description?: string }) {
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
