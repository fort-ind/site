import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GAME_ORIGIN_DIR, hostPrefix, hostnameSafe, ownOriginHost, readOwnOrigin } from './lib.ts';

const site = JSON.parse(readFileSync(path.join(process.cwd(), 'src', 'data', 'site.json'), 'utf8'));
const cfg = readOwnOrigin();
const slugs = Object.keys(cfg.games).sort();
const bad = slugs.filter((s) => !hostnameSafe(site.playUrl, s));
if (bad.length) {
  console.error(`These slugs can't be used as hostnames: ${bad.join(', ')}`);
  process.exit(1);
}
const wrangler = {
  $schema: '../../node_modules/wrangler/config-schema.json',
  name: 'fortind-game-origin',
  main: 'src/index.js',
  compatibility_date: '2026-11-30',
  workers_dev: false,
  preview_urls: false,
  vars: { HOST_PREFIX: hostPrefix(site.playUrl) },
  r2_buckets: [{ binding: 'GAMES', bucket_name: cfg.bucket }],
  routes: slugs.map((s) => ({ pattern: ownOriginHost(site.playUrl, s), custom_domain: true })),
};
writeFileSync(path.join(GAME_ORIGIN_DIR, 'wrangler.jsonc'), JSON.stringify(wrangler, null, 2) + '\n', 'utf8');
console.log(`workers/game-origin/wrangler.jsonc: ${slugs.length} custom domains (${wrangler.routes[0]?.pattern} …)`);
