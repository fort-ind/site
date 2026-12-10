import path from 'node:path';
import vm from 'node:vm';
import { SCRAPE, log, readJson, ROOT, writeJson } from '../lib/common.ts';
import { listArchive, listEmbedCodes, readCandidate } from '../lib/archive.ts';
import { classify } from '../lib/wrapper.ts';
import { normalizeWrapper } from './transforms.ts';

function scriptErrors(html: string): string[] {
  const errors: string[] = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)(?:<\/script\s*>|$)/gi)) {
    if (/\bsrc\s*=/i.test(m[1]) || /type\s*=\s*["']?(module|text\/template|text\/html|application\/json)/i.test(m[1]))
      continue;
    if (!m[2].trim()) continue;
    try {
      new vm.Script(m[2]);
    } catch (e) {
      errors.push(String((e as Error).message).slice(0, 200));
    }
  }
  return errors;
}

async function main() {
  const site = await readJson<{ playUrl: string }>(path.join(ROOT, 'src', 'data', 'site.json'));
  const cands = [...(await listArchive()), ...(await listEmbedCodes())];
  const counts: Record<string, number> = {};
  const problems: { id: string; problem: string }[] = [];
  const files: Record<string, { changes: string[]; notes: string[] }> = {};
  for (const c of cands) {
    const before = await readCandidate(c);
    const cb = classify(before);
    const once = normalizeWrapper(before, { playUrl: site.playUrl, kind: cb.kind });
    const twice = normalizeWrapper(once.html, { playUrl: site.playUrl, kind: cb.kind });
    const ca = classify(once.html);
    const da = ca.details as Record<string, any>;
    const problem = (p: string) => problems.push({ id: c.id, problem: p });
    if (twice.html !== once.html) problem('crap, a second run changes the file??');
    if (ca.kind !== cb.kind) problem(`kind changed: ${cb.kind} → ${ca.kind}`);
    if (ca.variant !== cb.variant && !(cb.variant === 'html5-snapshot' && ca.variant === 'html5-plain'))
      problem(`variant changed: ${cb.variant} → ${ca.variant}`);
    if (da.gadgetModule) problem(`${da.gadgetModule} <Module> tag(s) left`);
    if (da.jsapi) problem('jsapi script left');
    if (da.blobScripts) problem('blob: script left');
    if (da.emptyScriptSrc) problem('empty <script src=""> left');
    const errorsBefore = scriptErrors(before);
    const errorsAfter = scriptErrors(once.html);
    if (errorsAfter.length > errorsBefore.length)
      problem(`new syntax error(s): ${errorsAfter.filter((e) => !errorsBefore.includes(e)).join(' | ')}`);
    if (da.maeExportApis && !once.notes.some((n) => /maeExportApis_/.test(n.detail)))
      problem('maeExportApis_ call left');
    for (const ch of once.changes) counts[ch.transform] = (counts[ch.transform] ?? 0) + 1;
    files[c.id] = { changes: once.changes.map((x) => x.detail), notes: once.notes.map((x) => x.detail) };
  }
  await writeJson(path.join(SCRAPE, 'normalize-check.json'), {
    generatedAt: new Date().toISOString(),
    files: cands.length,
    changesByTransform: counts,
    problems,
    perFile: files,
  });
  log(`normalized ${cands.length} files`, counts);
  if (problems.length) {
    for (const p of problems.slice(0, 40)) log(`PROBLEM ${p.id}: ${p.problem}`);
    log(`${problems.length} problem(s); details in scrape/normalize-check.json`);
    process.exit(1);
  }
  log('no problems!! yay- details in scrape/normalize-check.json!');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
