import { readdirSync } from 'node:fs';
import path from 'node:path';
import redirectsJson from '../data/redirects.json' with { type: 'json' };

const PAGES_DIR = path.join('src', 'pages');

export const redirects = Object.entries(redirectsJson).map(([from, to]) => ({ from, to }));

export function pageFiles(root = process.cwd()): { path: string; file: string }[] {
  return readdirSync(path.join(root, PAGES_DIR), { recursive: true, encoding: 'utf8' })
    .map((name) => name.replace(/\\/g, '/'))
    .filter((name) => name.endsWith('.astro') && !name.includes('['))
    .map((name) => ({
      path: `/${name.replace(/\.astro$/, '').replace(/(^|\/)index$/, '')}`,
      file: `src/pages/${name}`,
    }));
}
