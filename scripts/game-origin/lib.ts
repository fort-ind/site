import { readFileSync } from 'node:fs';
import path from 'node:path';

export const GAME_ORIGIN_DIR = path.join(process.cwd(), 'workers', 'game-origin');
export const OWN_ORIGIN_FILE = path.join(GAME_ORIGIN_DIR, 'games.json');
export const WRANGLER_FILE = path.join(GAME_ORIGIN_DIR, 'wrangler.jsonc');

export type OwnOriginConfig = {
  note: string;
  bucket: string;
  games: Record<string, { engine: string; clash: string[]; prefix?: string }>;
};

export function readOwnOrigin(): OwnOriginConfig {
  return JSON.parse(readFileSync(OWN_ORIGIN_FILE, 'utf8'));
}

export function ownOriginKeyFor(cfg: OwnOriginConfig, r2Prefix: string): string | null {
  for (const [key, g] of Object.entries(cfg.games)) if ((g.prefix ?? `${key}/`) === r2Prefix) return key;
  return null;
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

export function wranglerConfig(cfg: OwnOriginConfig, playUrl: string) {
  const slugs = Object.keys(cfg.games).sort();
  const bad = slugs.filter((s) => !hostnameSafe(playUrl, s));
  if (bad.length) throw new Error(`These slugs can't be used as hostnames: ${bad.join(', ')}`);
  return {
    $schema: '../../node_modules/wrangler/config-schema.json',
    name: 'fortind-game-origin',
    main: 'src/index.js',
    compatibility_date: '2026-11-30',
    workers_dev: false,
    preview_urls: false,
    vars: { HOST_PREFIX: hostPrefix(playUrl) },
    r2_buckets: [{ binding: 'GAMES', bucket_name: cfg.bucket }],
    routes: slugs.map((s) => ({ pattern: ownOriginHost(playUrl, s), custom_domain: true })),
  };
}
