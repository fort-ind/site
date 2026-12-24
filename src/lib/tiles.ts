import { z } from 'astro/zod';
import homeGamesJson from '../data/home-games.json';
import { checkData } from './check-data';

const size = z.enum(['small', 'big']);

const tileSchema = z.strictObject({
  title: z.string().min(1),
  image: z.string().startsWith('/'),
  link: z.string().min(1).optional(),
  note: z.string().optional(),
  text: z.string().optional(),
  size: size.optional(),
});

const homeRowSchema = z.strictObject({
  heading: z.string().optional(),
  size: size.optional(),
  divider: z.boolean().optional(),
  games: z.array(tileSchema).min(1).max(4),
});

export type TileData = z.infer<typeof tileSchema>;
export type TileSize = z.infer<typeof size>;
export type HomeRow = z.infer<typeof homeRowSchema>;
export type HomePart = keyof typeof homeGamesJson;

let parts: Record<string, HomeRow[]> | undefined;

export function homeRows(part: HomePart): HomeRow[] {
  parts ??= checkData('src/data/home-games.json', z.record(z.string(), z.array(homeRowSchema)), homeGamesJson);
  return parts[part];
}

export function columnWidths(count: number, size: TileSize): number[] {
  if (size === 'big') return Array(count).fill(12 / count);
  return count === 3 ? [3, 4, 3] : Array(count).fill(3);
}
