import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WRANGLER_FILE, readOwnOrigin, wranglerConfig } from './lib.ts';

const site = JSON.parse(readFileSync(path.join(process.cwd(), 'src', 'data', 'site.json'), 'utf8'));
try {
  const wrangler = wranglerConfig(readOwnOrigin(), site.playUrl);
  writeFileSync(WRANGLER_FILE, JSON.stringify(wrangler, null, 2) + '\n', 'utf8');
  console.log(
    `workers/game-origin/wrangler.jsonc: ${wrangler.routes.length} custom domains (${wrangler.routes[0]?.pattern} …)`,
  );
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
