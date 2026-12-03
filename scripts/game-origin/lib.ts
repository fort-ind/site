import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const GAME_ORIGIN_DIR = path.join(process.cwd(), 'workers', 'game-origin');
const GAMES_FILE = path.join(GAME_ORIGIN_DIR, 'games.json');

export type OwnOriginConfig = {
  note: string;
  bucket: string;
  games: Record<string, { engine: string; clash: string[]; prefix?: string }>;
};

export function ownOriginKeyFor(cfg: OwnOriginConfig, r2Prefix: string): string | null {
  for (const [key, g] of Object.entries(cfg.games)) if ((g.prefix ?? `${key}/`) === r2Prefix) return key;
  return null;
}

export function readOwnOrigin(): OwnOriginConfig {
  return JSON.parse(readFileSync(GAMES_FILE, 'utf8'));
}

export function writeOwnOrigin(cfg: OwnOriginConfig) {
  writeFileSync(GAMES_FILE, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

export function hostPrefix(playUrl: string) {
  return new URL(playUrl).hostname.split('.')[0] + '-';
}

export function ownOriginHost(playUrl: string, slug: string) {
  const host = new URL(playUrl).hostname;
  return `${hostPrefix(playUrl)}${slug}.${host.split('.').slice(1).join('.')}`;
}

export function ownOriginUrl(playUrl: string, slug: string) {
  return `https://${ownOriginHost(playUrl, slug)}/index.html`;
}

export function hostnameSafe(playUrl: string, slug: string) {
  const label = hostPrefix(playUrl) + slug;
  return /^[a-z0-9-]+$/.test(slug) && !slug.endsWith('-') && label.length <= 63;
}
