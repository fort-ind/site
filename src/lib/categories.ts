// :3
export const CATEGORIES = ['html', 'codepen', 'flash', 'retro', 'minecraft', 'doodles'] as const;

export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_FOLDER: Record<Category, string> = {
  html: 'html',
  codepen: 'codepen',
  flash: 'flash',
  retro: 'retroclassic-mostly-emulated',
  minecraft: 'minecraft',
  doodles: 'doodles',
};

export function defaultGamePath(category: Category, slug: string): string {
  return `/games/${CATEGORY_FOLDER[category]}/${slug}`;
}
