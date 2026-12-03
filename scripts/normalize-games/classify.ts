import path from 'node:path';
import { SCRAPE, log, writeJson } from '../lib/common.ts';
import { listArchive, listEmbedCodes, readCandidate } from '../lib/archive.ts';
import { classify, metaInfo } from '../lib/wrapper.ts';

async function main() {
  const cands = [...(await listArchive()), ...(await listEmbedCodes())];
  const files: Record<string, unknown> = {};
  const byVariant: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  for (const c of cands) {
    const html = await readCandidate(c);
    const cl = classify(html);
    const meta = metaInfo(html);
    files[c.id] = {
      source: c.source,
      folder: c.folder,
      file: c.file,
      size: c.size,
      pagePath: c.pagePath,
      kind: cl.kind,
      variant: cl.variant,
      title: meta.title,
      ogTitle: meta.ogTitle,
      details: cl.details,
    };
    byVariant[cl.variant] = (byVariant[cl.variant] ?? 0) + 1;
    byKind[cl.kind] = (byKind[cl.kind] ?? 0) + 1;
  }
  await writeJson(path.join(SCRAPE, 'game-variants.json'), {
    generatedAt: new Date().toISOString(),
    counts: {
      total: cands.length,
      archive: cands.filter((c) => c.source === 'archive').length,
      embed: cands.filter((c) => c.source === 'embed').length,
      byKind,
      byVariant,
    },
    files,
  });
  log(`classified ${cands.length} files`, byKind, byVariant);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
