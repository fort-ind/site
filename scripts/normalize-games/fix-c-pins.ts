import path from 'node:path';
import { ROOT, SCRAPE, log, readJson, writeJson } from '../lib/common.ts';
import { BLOCKED_JSDELIVR_USERS } from './transforms.ts';

const PATTERNS: { provider: string; re: RegExp; pin: (m: RegExpMatchArray, commit: string) => string }[] = [
  {
    provider: 'jsdelivr-gh',
    re: /^(https:\/\/cdn\.jsdelivr\.net\/gh\/([^/@]+)\/[^/@]+)(@[^/]+)?/,
    pin: (m, c) => `${m[1]}@${c}`,
  },
  {
    provider: 'cdn-statically-io',
    re: /^(https:\/\/cdn\.statically\.io\/gh\/([^/]+)\/[^/]+\/)([^/]+)/,
    pin: (m, c) => `${m[1]}${c}`,
  },
  {
    provider: 'raw-githubusercontent-com',
    re: /^(https:\/\/raw\.githubusercontent\.com\/([^/]+)\/[^/]+\/)((?:refs\/heads\/)?[^/]+)/,
    pin: (m, c) => `${m[1]}${c}`,
  },
  {
    provider: 'rawcdn-githack-com',
    re: /^(https:\/\/rawcdn\.githack\.com\/([^/]+)\/[^/]+\/)([^/]+)/,
    pin: (m, c) => `${m[1]}${c}`,
  },
];

async function main() {
  const deps = await readJson<any>(path.join(SCRAPE, 'external-deps.json'));
  const rules = new Map<string, { from: string; to: string; provider: string; users: Set<string> }>();
  const skipped: { url: string; reason: string }[] = [];
  for (const f of deps.floating) {
    if (!f.resolvedCommit || !/^[0-9a-f]{40}$/.test(f.resolvedCommit)) {
      if (f.resolvedCommit) skipped.push({ url: f.url, reason: `not a git commit (${f.resolvedCommit})` });
      continue;
    }
    const pat = PATTERNS.find((x) => x.provider === f.provider);
    const m = pat ? f.url.match(pat.re) : null;
    if (!pat || !m) {
      skipped.push({ url: f.url, reason: 'no pin pattern for this URL' });
      continue;
    }
    if (BLOCKED_JSDELIVR_USERS.some((u) => u.toLowerCase() === m[2].toLowerCase()) && f.provider === 'jsdelivr-gh') {
      skipped.push({ url: f.url, reason: 'jsDelivr-blocked user: handled by Fix F' });
      continue;
    }
    const from = m[0].replace(/\/$/, '');
    const to = pat.pin(m, f.resolvedCommit).replace(/\/$/, '');
    if (from === to) continue;
    const r = rules.get(from) ?? { from, to, provider: f.provider, users: new Set<string>() };
    if (r.to !== to) skipped.push({ url: f.url, reason: `conflicting pin ${to} vs ${r.to}` });
    f.users.forEach((u: string) => r.users.add(u));
    rules.set(from, r);
  }
  const out = {
    generatedAt: new Date().toISOString(),
    note: '',
    rules: [...rules.values()]
      .sort((a, b) => a.from.localeCompare(b.from))
      .map((r) => ({ from: r.from, to: r.to, provider: r.provider, files: r.users.size })),
    skipped,
  };
  await writeJson(path.join(ROOT, 'scripts', 'normalize-games', 'fix-c-pins.json'), out);
  log(
    `Fix C: ${out.rules.length} prefix rules covering ${deps.floating.filter((f: any) => f.resolvedCommit).length} resolved URLs; ${skipped.length} skipped`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
