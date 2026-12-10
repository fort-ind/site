import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { loadR2Env, R2, TEST_PREFIX } from './ingest/r2.ts';
import { NAV_CATEGORIES, type Guess } from './ingest/infer.ts';
import {
  applyAnswers,
  analyze,
  finish,
  inputFrom,
  validateOverrides,
  type Draft,
  type Input,
  type Overrides,
  type Result,
} from './ingest/pipeline.ts';
import { closeBrowser } from './ingest/render.ts';
import { INBOX, INBOX_DONE, ROOT, WORK, loadSiteData, Tx } from './ingest/site-data.ts';
import { KINDS, type Kind } from '../src/lib/game-schema.ts';
import type { Category } from '../src/lib/categories.ts';
import { createInterface, type Interface } from 'node:readline';

const VALUE_FLAGS = [
  'kind',
  'title',
  'category',
  'slug',
  'thumbnail',
  'description',
  'popular',
  'popular-label',
  'subcategory',
  'core',
  'r2-prefix',
];
const BOOL_FLAGS = [
  'featured',
  'hidden',
  'raw',
  'no-render-check',
  'replace',
  'yes',
  'interactive',
  'dry-run',
  'no-upload',
  'ci',
  'no-build',
  'help',
];

const USAGE = `Add a game to the site.

  pnpm add-game                         process everything in games-inbox/ (or ask, if it's empty)
  pnpm add-game <file.html | folder | URL | game.json> [options]

Options (each one skips its question):
  --title "…"          --category html|codepen|flash|retro|minecraft
  --slug some-name     --kind flash|emulated|port|unity|html5|loader|unknown
  --thumbnail <URL or image file>     --description "…"
  --featured           --popular <rank>       --core <EmulatorJS core, for ROMs>
  --raw                upload the file exactly as-is (no clean-up at all)
  --no-render-check    skip the automatic render check (games that need a login or a gamepad etc)
  --replace            update a game that already exists (same slug)
  --no-upload          don't upload: put the game in games-upload/ (uploaded when merged into next)
  --dry-run            show what would happen; upload and like do nothing
  --yes                never ask
  --no-build           skip the validation build at the end BE CAREFUL!!!`;

type Args = { positional: string[]; values: Record<string, string>; bools: Set<string> };

function parseArgs(argv: string[]): Args {
  const out: Args = { positional: [], values: {}, bools: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    if (!a.startsWith('-')) {
      out.positional.push(a);
      continue;
    }
    const m = a.match(/^--([a-z0-9-]+)(?:=([\s\S]*))?$/);
    if (!m) throw new Error(`unknown option ${a} (see pnpm add-game --help)`);
    const [, name, inline] = m;
    if (BOOL_FLAGS.includes(name)) {
      if (inline !== undefined) throw new Error(`--${name} doesn't take a value`);
      out.bools.add(name);
    } else if (VALUE_FLAGS.includes(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`--${name} needs a value`);
      out.values[name] = v;
    } else throw new Error(`unknown option --${name} (see pnpm add-game --help)`);
  }
  return out;
}

function flagOverrides(a: Args): Overrides {
  const v = a.values;
  const raw: Record<string, unknown> = {
    title: v.title,
    category: v.category,
    slug: v.slug,
    kind: v.kind,
    thumbnail: v.thumbnail,
    description: v.description,
    subcategory: v.subcategory,
    core: v.core,
    popularLabel: v['popular-label'],
    popular: v.popular !== undefined ? Number(v.popular) : undefined,
    featured: a.bools.has('featured') || undefined,
    hidden: a.bools.has('hidden') || undefined,
    raw: a.bools.has('raw') || undefined,
    renderCheck: a.bools.has('no-render-check') ? false : undefined,
  };
  return validateOverrides(raw, 'command line');
}

type Item = { input: Input; overrides: Overrides; moveAfter: string[]; label: string };

function sidecar(file: string): Overrides {
  if (!existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${path.relative(ROOT, file)} is not valid JSON: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${path.relative(ROOT, file)} must be a JSON object!`);
  return validateOverrides(raw as Record<string, unknown>, path.relative(ROOT, file).replace(/\\/g, '/'));
}

function inboxItems(flags: Overrides): { items: Item[]; errors: { label: string; error: string }[] } {
  const items: Item[] = [];
  const errors: { label: string; error: string }[] = [];
  if (!existsSync(INBOX)) return { items, errors };
  const entries = readdirSync(INBOX).filter((e) => e !== 'done' && !e.startsWith('.') && !/^readme(\.md)?$/i.test(e));
  const bases = new Set<string>();
  for (const e of entries) {
    const abs = path.join(INBOX, e);
    const label = `games-inbox/${e}`;
    const isDir = statSync(abs).isDirectory();
    if (!isDir && !/\.html?$/i.test(e)) continue;
    const base = isDir ? e : e.replace(/\.html?$/i, '');
    bases.add(base);
    const side = path.join(INBOX, `${base}.json`);
    try {
      const input = inputFrom(abs);
      items.push({
        input,
        overrides: { ...flags, ...sidecar(side) },
        moveAfter: [abs, ...(existsSync(side) ? [side] : [])],
        label,
      });
    } catch (err) {
      errors.push({ label, error: (err as Error).message });
    }
  }
  for (const e of entries.filter((x) => /\.json$/i.test(x) && !bases.has(x.replace(/\.json$/i, '')))) {
    const abs = path.join(INBOX, e);
    items.push({ input: { type: 'json', path: abs }, overrides: flags, moveAfter: [abs], label: `games-inbox/${e}` });
  }
  return { items, errors };
}

function moveToDone(files: string[]) {
  if (!files.length) return;
  mkdirSync(INBOX_DONE, { recursive: true });
  for (const f of files) {
    if (!existsSync(f)) continue;
    let to = path.join(INBOX_DONE, path.basename(f));
    if (existsSync(to)) {
      const ext = path.extname(f);
      to = path.join(INBOX_DONE, `${path.basename(f, ext)}-${Date.now()}${ext}`);
    }
    renameSync(f, to);
  }
}

async function askUnsure(p: Prompter, d: Draft, full: boolean): Promise<Overrides> {
  const a: Overrides = {};
  const given = d.overrides;
  console.log(`\n${d.label}`);
  console.log(`  title:    ${d.title.value}  (${d.title.confidence === 'given' ? 'given' : `from ${d.title.from}`})`);
  console.log(`  category: ${d.category.value}  (${d.category.confidence === 'given' ? 'given' : d.category.from})`);
  console.log(`  slug:     ${d.slug}`);
  if (d.embedType === 'hosted') console.log(`  type:     ${d.kind}${d.cl ? ` (${d.cl.variant})` : ''}`);
  if (d.duplicates.length) console.log(`  woah there: this may already be on the site: ${d.duplicates.join('; ')}`);
  if (d.embedType === 'hosted' && !given.kind && (d.kind === 'unknown' || full)) {
    if (d.kind === 'unknown')
      console.log("  The game wasn't recognised. Pick what kind it is (unknown = generic clean-up only).");
    const k = await p.choose<Kind>('Game type?', [...KINDS], d.kind);
    if (k !== d.kind || d.kind === 'unknown') a.kind = k;
  }
  if (!given.title && (full || d.title.confidence === 'low')) {
    const t = await p.ask('Title', d.title.value);
    if (t !== d.title.value || d.title.confidence === 'low') a.title = t;
  }
  if (!given.category && (full || d.category.confidence === 'low' || a.kind)) {
    const c = await p.choose<Category>('Category?', NAV_CATEGORIES, d.category.value);
    if (c !== d.category.value || d.category.confidence === 'low') a.category = c;
  }
  if (full && !given.slug && !d.existing) {
    const s = await p.ask('Slug (part of the address; letters, digits and "-")', d.slug);
    if (s !== d.slug) a.slug = validateOverrides({ slug: s }, 'slug').slug;
  }
  if (full) {
    if (!given.thumbnail) {
      const t = await p.ask('Thumbnail image URL or file (optional, Enter to skip)');
      if (t) a.thumbnail = t;
    }
    if (given.featured === undefined && (await p.yesNo('Feature it in the home page spotlight?'))) {
      a.featured = true;
      if (!given.description) {
        const desc = await p.ask('Short description for the spotlight (optional)');
        if (desc) a.description = desc;
      }
    }
    if (given.popular === undefined) {
      const r = await p.ask('Add it to "most popular"? Type its rank (1 = top), or Enter to skip');
      if (r) a.popular = validateOverrides({ popular: Number(r) }, 'popular').popular;
    }
  }
  return a;
}

function today() {
  return new Date().toLocaleDateString('sv-SE');
}

function runBuild(): { ok: boolean; output: string } {
  const r = spawnSync('pnpm build', { cwd: ROOT, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, output: `${r.stdout ?? ''}\n${r.stderr ?? ''}` };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.bools.has('help')) {
    console.log(USAGE);
    return;
  }
  const ci = args.bools.has('ci');
  const dryRun = args.bools.has('dry-run');
  const prompting = !ci && !args.bools.has('yes') && (!!process.stdin.isTTY || args.bools.has('interactive'));
  const prefix = args.values['r2-prefix'] ?? '';
  if (prefix && !prefix.startsWith(TEST_PREFIX))
    throw new Error(`--r2-prefix must start with ${TEST_PREFIX} (it is only for tests)`);
  const flags = flagOverrides(args);
  const data = await loadSiteData();
  const { env } = loadR2Env();
  const r2 = env && !args.bools.has('no-upload') ? new R2(env) : null;
  if (prefix && !r2) throw new Error('--r2-prefix needs the R2 keys (and no --no-upload)');
  if (!r2 && !dryRun)
    console.log(
      env
        ? 'Not uploading (--no-upload): games go to games-upload/.'
        : 'No R2 keys here, so games go to games-upload/ and are uploaded when the pull request is merged.',
    );
  if (env && env.bucket !== data.ownOrigin.bucket)
    console.warn(
      `warning: R2_BUCKET is "${env.bucket}" but workers/game-origin/games.json uses "${data.ownOrigin.bucket}"`,
    );

  const p = new Prompter();
  let items: Item[] = [];
  const failed: { label: string; error: string }[] = [];
  let full = false;
  if (args.positional.length) {
    for (const a of args.positional) {
      try {
        items.push({ input: inputFrom(a), overrides: flags, moveAfter: [], label: a });
      } catch (e) {
        failed.push({ label: a, error: (e as Error).message });
      }
    }
  } else {
    const inbox = inboxItems(flags);
    items = inbox.items;
    failed.push(...inbox.errors);
    if (!items.length && !failed.length) {
      if (!prompting) {
        console.log(ci ? 'games-inbox/ is empty: nothing to do.' : USAGE);
        return;
      }
      for (;;) {
        const answer = cleanPath(
          await p.ask('Game .html file, folder, game .json or URL (drag the file here, or Enter to stop)'),
        );
        if (!answer) {
          p.close();
          return;
        }
        try {
          const input = inputFrom(answer);
          console.log(`  using ${input.type === 'url' ? input.url : input.path}`);
          items.push({ input, overrides: flags, moveAfter: [], label: answer });
          break;
        } catch (e) {
          console.log(`  ${(e as Error).message}. Try again.`);
          if (p.ended) {
            p.close();
            return;
          }
        }
      }
      full = true;
    }
  }

  const tx = new Tx();
  const results: Result[] = [];
  const moves: string[] = [];
  const shotsDir = path.join(WORK, 'shots');
  for (const item of items) {
    try {
      const draft = await analyze(item.input, item.overrides, data, { replace: args.bools.has('replace') });
      draft.label = item.label;
      if (prompting) applyAnswers(draft, data, await askUnsure(p, draft, full));
      console.log(`\nworking on ${item.label} …`);
      const res = await finish(draft, data, {
        tx,
        r2,
        prefix,
        dryRun,
        ci,
        shotsDir,
        today: today(),
      });
      results.push(res);
      moves.push(...item.moveAfter);
      console.log(`\n${consoleReport(res, dryRun)}`);
    } catch (e) {
      failed.push({ label: item.label, error: (e as Error).message });
      console.error(`\n${item.label}: not added: ${(e as Error).message}`);
    }
  }
  p.close();
  await closeBrowser();

  let buildError: string | null = null;
  if (results.length && !dryRun && !args.bools.has('no-build')) {
    console.log('\nrunning the validation build (pnpm build) this may take a bit …');
    const b = runBuild();
    if (!b.ok) {
      buildError =
        b.output
          .split('\n')
          .filter((l) => /error|invalid|fail|✘|expected/i.test(l))
          .slice(-15)
          .join('\n') || b.output.slice(-3000);
      tx.revert();
      console.error(`\nThe build failed :( so nothing was added (files were put back :p):\n${buildError}`);
    } else console.log('build ok!');
  }
  const added = buildError ? [] : results;
  if (added.length && !dryRun) moveToDone(moves);

  mkdirSync(WORK, { recursive: true });
  const runUrl = process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null;
  const allFailed = [...failed, ...(buildError ? [{ label: 'validation build', error: buildError }] : [])];
  const body = added.length
    ? prBody(added, allFailed, runUrl)
    : `## Nothing was added\n\n${allFailed.map((f) => `- **${f.label}**: ${f.error}`).join('\n')}\n`;
  writeFileSync(path.join(WORK, 'report.md'), body);
  if (ci) {
    writeFileSync(path.join(WORK, 'pr-title.txt'), added.length ? prTitle(added) : '');
    writeFileSync(path.join(WORK, 'pr-body.md'), body);
    writeFileSync(
      path.join(WORK, 'slugs.txt'),
      added
        .map((r) => r.draft.slug)
        .join('-')
        .slice(0, 60),
    );
    const needs = added.some((r) => r.draft.flags.length) || allFailed.length > 0;
    if (needs) writeFileSync(path.join(WORK, 'needs-input'), 'yes\n');
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
  }
  if (!items.length && failed.length) for (const f of failed) console.error(`${f.label}: ${f.error}`);
  if (dryRun) console.log('\n(dry run: nothing was uploaded or written)');
  else if (added.length) {
    console.log(`\nDone: ${added.length} game(s) added. Check them with pnpm dev, then commit.`);
    if (added.some((r) => r.staged.length))
      console.log('Commit games-upload/ too: it is uploaded to R2 when the pull request is merged into next.');
    if (added.some((r) => r.origin === 'own'))
      console.log(
        'A game got its own origin: run pnpm game-origin:deploy when you publish (for devs only if your just adding a game dw about this',
      );
  }
  if (allFailed.length && !added.length) process.exitCode = 1;
}

class Prompter {
  private rl: Interface | null = null;
  private lines: string[] = [];
  private waiting: ((line: string | null) => void) | null = null;
  ended = false;

  constructor(
    private input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
    private output: NodeJS.WritableStream = process.stdout,
  ) {}

  private readTty(prompt: string): Promise<string | null> {
    return new Promise((resolve) => {
      const rl = createInterface({ input: this.input, output: this.output, terminal: true });
      let done = false;
      rl.on('SIGINT', () => {
        rl.close();
        this.output.write('\n');
        process.exit(130);
      });
      rl.on('close', () => {
        if (done) return;
        done = true;
        this.output.write('\n');
        resolve(null);
      });
      rl.question(prompt, (answer) => {
        done = true;
        rl.close();
        resolve(answer);
      });
    });
  }

  private readPiped(prompt: string): Promise<string | null> {
    if (!this.rl) {
      this.rl = createInterface({ input: this.input, terminal: false });
      this.rl.on('line', (line) => {
        if (this.waiting) {
          const w = this.waiting;
          this.waiting = null;
          w(line);
        } else this.lines.push(line);
      });
      this.rl.on('close', () => {
        this.ended = true;
        this.waiting?.(null);
        this.waiting = null;
      });
    }
    this.output.write(prompt);
    const next: Promise<string | null> = this.lines.length
      ? Promise.resolve(this.lines.shift()!)
      : this.ended
        ? Promise.resolve(null)
        : new Promise((resolve) => (this.waiting = resolve));
    return next.then((line) => {
      this.output.write(`${line ?? ''}\n`);
      return line;
    });
  }

  private async read(question: string, fallback: string): Promise<string> {
    if (this.ended) return fallback;
    const prompt = `${question}${fallback ? ` [${fallback}]` : ''}: `;
    const line = this.input.isTTY ? await this.readTty(prompt) : await this.readPiped(prompt);
    if (line === null) this.ended = true;
    return line?.trim() || fallback;
  }

  async ask(question: string, fallback = ''): Promise<string> {
    this.output.write('\n');
    return this.read(question, fallback);
  }

  async choose<T extends string>(question: string, options: T[], fallback: T): Promise<T> {
    this.output.write(`\n${question}\n`);
    options.forEach((o, i) => this.output.write(`  ${i + 1}) ${o}${o === fallback ? '  (guess)' : ''}\n`));
    for (;;) {
      const a = await this.read('pick a number, or press Enter for the guess', String(options.indexOf(fallback) + 1));
      const n = Number(a);
      if (Number.isInteger(n) && n >= 1 && n <= options.length) return options[n - 1];
      const byName = options.find((o) => o.toLowerCase() === a.toLowerCase());
      if (byName) return byName;
      if (this.ended) return fallback;
      this.output.write(`  "${a}" isn't one of the choices\n`);
    }
  }

  async yesNo(question: string, fallback = false): Promise<boolean> {
    const a = (await this.ask(`${question} (y/n)`, fallback ? 'y' : 'n')).toLowerCase();
    return a.startsWith('y');
  }

  close() {
    this.rl?.close();
  }
}

function cleanPath(answer: string) {
  const p = answer
    .trim()
    .replace(/^&\s*/, '')
    .replace(/^["']|["']$/g, '')
    .trim();
  return process.platform === 'win32' ? p.replace(/^\/([a-zA-Z])\//, '$1:/') : p;
}

const rel = (f: string | null) => (f ? path.relative(ROOT, f).replace(/\\/g, '/') : '');

function sure(g: Guess<string>) {
  if (g.confidence === 'given') return `(set by ${g.from})`;
  if (g.confidence === 'high') return `(from ${g.from})`;
  if (g.confidence === 'medium') return `(from ${g.from}; probably right)`;
  return `(guessed from ${g.from}: please check)`;
}

function cleanup(r: Result): string[] {
  const counts = new Map<string, number>();
  for (const c of r.changes) {
    const d = c.detail.replace(/: .*$/, '');
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return [...counts].map(([d, n]) => (n > 1 ? `${d} (×${n})` : d));
}

function renderLine(r: Result): string {
  if (r.render) {
    const what = r.render.ok
      ? 'renders'
      : r.render.blank
        ? 'stayed blank'
        : r.render.sdkErrors.length
          ? 'ad-SDK errors'
          : `failed (${r.render.error ?? 'error'})`;
    const fixE =
      r.fixEStep === 2
        ? '; kept the original ad SDK (it broke with the stub)'
        : r.fixEStep === 1
          ? '; ad-SDK stub works'
          : '';
    return `${what}${fixE} (screenshot ${r.render.screenshot})`;
  }
  if (r.urlCheck) return `URL ${r.urlCheck.detail}`;
  return 'skipped';
}

type Line = [string, string];

function details(r: Result): Line[] {
  const d = r.draft;
  const lines: Line[] = [
    ['file', rel(r.file)],
    ['title', `${d.title.value} ${sure(d.title)}`],
    ['category', `${d.category.value} ${sure(d.category as Guess<string>)}`],
    ['slug', `${d.slug} (from ${d.slugFrom})`],
  ];
  if (d.embedType === 'hosted') {
    lines.push([
      'game type',
      `${d.kind}${d.cl && d.kindFrom === 'the classifier' ? ` (${d.cl.variant})` : ''}, from ${d.kindFrom}`,
    ]);
    lines.push(['hosted at', `${r.hostedUrl} (${r.origin === 'own' ? 'its own origin' : 'the shared play origin'})`]);
    if (r.clashes.length)
      lines.push([
        'saves',
        `would clash with ${r.clashes.map((c) => `${c.path} (${c.names.join(', ')})`).join('; ')}, so it gets its own origin`,
      ]);
    for (const m of r.moves.filter((x) => !x.problem))
      lines.push(['moved', `${m.path} to its own origin too (${m.file})`]);
    const c = cleanup(r);
    lines.push([
      'clean-up',
      c.length ? c.join(', ') : d.raw ? 'none (--raw: uploaded exactly as-is)' : 'nothing needed',
    ]);
    if (r.floating.length) lines.push(['floating', `still loads ${r.floating.join(', ')} (may change at any time)`]);
    const sent = r.uploaded.filter((u) => !u.skipped).length;
    const already = r.uploaded.length - sent;
    if (r.uploaded.length)
      lines.push([
        'uploaded',
        `${sent} file(s) to R2, ${already ? ` (${already} shared mirror file(s) were already there)` : ''}`,
      ]);
    if (r.staged.length)
      lines.push([
        'upload later',
        `${r.staged.length} file(s) in games-upload/${d.slug}/${r.stagedMirror ? ` (+ a list of ${r.stagedMirror} mirror file(s) it needs)` : ''}; uploaded to R2 when merged into next`,
      ]);
    if (d.skippedFiles.length)
      lines.push(['not uploaded', `${d.skippedFiles.join(', ')} (service workers are never uploaded)`]);
  } else lines.push(['embed', `${d.embedType} ${d.src}`]);
  for (const n of d.notes) lines.push(['note', n]);
  lines.push(['render check', renderLine(r)]);
  return lines;
}

function consoleReport(r: Result, dryRun: boolean): string {
  const d = r.draft;
  const head = `${dryRun ? 'Would add' : 'Added'} "${d.title.value}" → ${d.path}`;
  const body = details(r).map(([k, v]) => `  ${(k + ':').padEnd(14)}${v}`);
  const check = d.flags.length ? ['  please check:', ...d.flags.map((f) => `    - ${f.reason}`)] : [];
  const json =
    dryRun && r.game
      ? [
          '  game file would be:',
          ...JSON.stringify(r.game, null, 2)
            .split('\n')
            .map((l) => `    ${l}`),
        ]
      : [];
  return [head, ...body, ...check, ...json].join('\n');
}

function prTitle(results: Result[]): string {
  const titles = results.map((r) => r.draft.title.value);
  return titles.length === 1
    ? `Add game: ${titles[0]}`
    : `Add ${titles.length} games: ${titles.join(', ')}`.slice(0, 200);
}

function prBody(results: Result[], failed: { label: string; error: string }[], runUrl: string | null): string {
  const out: string[] = [];
  const unsure = results.filter((r) => r.draft.flags.length);
  if (unsure.length || failed.length) {
    out.push('## Needs your input', '');
    for (const r of unsure)
      for (const f of r.draft.flags) out.push(`- **${r.draft.title.value}** (\`${rel(r.file)}\`): ${f.reason}`);
    for (const f of failed) out.push(`- **${f.label}** was not added: ${f.error}`);
    out.push(
      '',
      "To fix a title, category or anything else: open **Files changed**, edit the game's `.json` file in this pull request, then merge.",
      '',
    );
  }
  out.push('## Added', '');
  for (const r of results) {
    out.push(`### ${r.draft.title.value} → \`${r.draft.path}\``, '', '| | |', '|---|---|');
    for (const [k, v] of details(r)) out.push(`| ${k} | ${v.replace(/\|/g, '\\|')} |`);
    out.push('');
  }
  if (results.some((r) => r.origin === 'own'))
    out.push('After merging, run `pnpm game-origin:deploy` so the new `play-<slug>` hostname exists.', '');
  if (results.some((r) => r.staged.length))
    out.push(
      'Before merging, check that every folder in `games-upload/` belongs to a game in this pull request: merging uploads them to R2.',
      '',
    );
  out.push(
    runUrl
      ? `Screenshots of the render check are attached to the [workflow run](${runUrl}).`
      : 'Screenshots are in `.ingest/shots/`.',
    '',
    "Merging adds the game to `next`: it then shows in the nav, its category page, What's new and search.",
  );
  return out.join('\n') + '\n';
}

main().catch(async (e) => {
  await closeBrowser().catch(() => {});
  console.error(String(e?.message ?? e));
  process.exit(1);
});
