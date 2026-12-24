import type { AstroIntegration } from 'astro';
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redirects } from '../lib/page-files.ts';

const RUFFLE_SKIP = new Set(['package.json', 'README.md']);

async function exists(file: string) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export default function siteFiles(): AstroIntegration {
  let root = '';
  return {
    name: 'site-files',
    hooks: {
      'astro:config:setup': async ({ config, logger }) => {
        root = fileURLToPath(config.root);
        const from = path.join(root, 'node_modules', '@ruffle-rs', 'ruffle');
        const to = path.join(fileURLToPath(config.publicDir), 'ruffle');
        const version = JSON.parse(await readFile(path.join(from, 'package.json'), 'utf8')).version as string;
        const stamp = path.join(root, 'node_modules', '.ruffle-copied');
        if (
          (await exists(stamp)) &&
          (await readFile(stamp, 'utf8')) === version &&
          (await exists(path.join(to, 'ruffle.js')))
        )
          return;
        await rm(to, { recursive: true, force: true });
        await mkdir(to, { recursive: true });
        for (const f of await readdir(from)) if (!RUFFLE_SKIP.has(f)) await cp(path.join(from, f), path.join(to, f));
        await writeFile(stamp, version);
        logger.info(`copied Ruffle ${version} to public/ruffle`);
      },
      'astro:build:done': async ({ dir, logger }) => {
        const out = fileURLToPath(dir);
        for (const { from, to } of redirects) {
          const target = to === '/' ? 'index.html' : `${to.slice(1)}.html`;
          if (!(await exists(path.join(out, target))))
            throw new Error(`src/data/redirects.json: ${from} redirects to ${to}, which was not built`);
        }
        const lines = redirects.map(({ from, to }) => `${from} ${to} 301`);
        await writeFile(path.join(out, '_redirects'), lines.join('\n') + '\n');
        logger.info(`wrote _redirects (${lines.length} rules)`);
      },
    },
  };
}
