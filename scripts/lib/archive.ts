import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { ARCHIVE_DIR, PARSED, exists, readJsonOr, requireArchiveDir } from './common.ts';

export type Candidate = {
  id: string;
  source: 'archive' | 'embed';
  folder: string;
  file: string;
  abs: string;
  size: number;
  pagePath?: string;
  embedIndex?: number;
};

export async function listArchive(): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await walk(abs);
      else if (/\.html?$/i.test(e.name)) {
        const rel = path.relative(ARCHIVE_DIR, abs).replace(/\\/g, '/');
        const s = await stat(abs);
        out.push({
          id: `archive:${rel}`,
          source: 'archive',
          folder: rel.split('/')[0],
          file: e.name,
          abs,
          size: s.size,
        });
      }
    }
  };
  await walk(requireArchiveDir());
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export async function listEmbedCodes(): Promise<Candidate[]> {
  const idx = await readJsonOr<{ path: string; index: number; file: string; resolution: string }[]>(
    path.join(PARSED, 'embed-codes.json'),
    [],
  );
  const out: Candidate[] = [];
  for (const e of idx) {
    const abs = path.join(PARSED, 'embed-code', e.file);
    if (!(await exists(abs))) continue;
    const s = await stat(abs);
    out.push({
      id: `embed:${e.path}#${e.index}`,
      source: 'embed',
      folder: e.path.split('/')[1] ?? '',
      file: e.file,
      abs,
      size: s.size,
      pagePath: e.path,
      embedIndex: e.index,
    });
  }
  return out;
}

export async function readCandidate(c: Candidate) {
  return readFile(c.abs, 'utf8');
}
