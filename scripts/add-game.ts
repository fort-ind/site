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
import { createInterface, type Interface } from 'node:readline';
import type { Category } from '../src/lib/categories.ts';
import { KINDS, type Kind } from '../src/lib/game-schema.ts';
import { NAV_CATEGORIES, inferCategory, type Guess } from './ingest/infer.ts';
import {
  analyze,
  applyAnswers,
  finish,
  inputFrom,
  loadThumbnail,
  slugFor,
  slugProblem,
  validateOverrides,
  type Draft,
  type FixE,
  type Input,
  type Overrides,
  type Result,
} from './ingest/pipeline.ts';
import { R2, TEST_PREFIX, loadR2Env, type Uploaded } from './ingest/r2.ts';
import { closeBrowser, type RenderOutcome } from './ingest/render.ts';
import {
  INBOX,
  INBOX_DONE,
  ROOT,
  Tx,
  WORK,
  loadSiteData,
  relPath,
  splitNames,
  type SiteData,
} from './ingest/site-data.ts';

const USAGE = `Add a game to the site.

  pnpm add-game                         process everything in games-inbox/ (or ask, if it's empty)
  pnpm add-game <file.html | folder | URL | game.json> [options]

Options (each one skips its question):
  --title "…"          --category html|codepen|flash|retro|minecraft
  --slug some-name     --kind flash|emulated|port|unity|html5|loader|unknown
  --thumbnail <URL or image file>     --description "…"
  --alias "…"          another name people search for (never shown; repeat it for more than one)
  --featured           --popular <rank>       --core <EmulatorJS core, for ROMs>
  --raw                upload the file exactly as-is (no clean-up at all)
  --no-render-check    skip the automatic render check (games that need a login or a gamepad etc)
  --replace            update a game that already exists (same slug)
  --no-upload          don't upload: put the game in games-upload/ (uploaded when merged into next)
  --dry-run            show what would happen; upload and like do nothing
  --yes                never ask
  --no-build           skip the validation build at the end BE CAREFUL!!!`;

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

const LIST_FLAGS = ['alias'];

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

type Args = {
  positional: string[];
  values: Record<string, string>;
  lists: Record<string, string[]>;
  bools: Set<string>;
};

type Run = {
  ci: boolean;
  dryRun: boolean;
  prompting: boolean;
  replace: boolean;
  upload: boolean;
  build: boolean;
  prefix: string;
};

type Item = { input: Input; overrides: Overrides; moveAfter: string[]; label: string };
type Failure = { label: string; error: string };
type Picked = { items: Item[]; failed: Failure[]; full: boolean };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.bools.has('help')) {
    console.log(USAGE);
    return;
  }
  const run = runOptions(args);
  const flags = flagOverrides(args);
  const data = await loadSiteData();
  const r2 = connectR2(data, run);

  const prompter = new Prompter();
  const picked = await pickItems(args.positional, flags, prompter, run);
  if (!picked) {
    prompter.close();
    return;
  }
  for (const f of picked.failed) console.error(`${f.label}: ${f.error}`);

  const tx = new Tx();
  const done = await addItems(picked, data, prompter, run, tx, r2);
  prompter.close();
  await closeBrowser();

  const buildError = done.results.length && !run.dryRun && run.build ? validationBuild() : null;
  if (buildError) {
    tx.revert();
    console.error(`\nThe build failed :( so nothing was added (files were put back :p):\n${buildError}`);
  }
  const added = buildError ? [] : done.results;
  if (added.length && !run.dryRun) moveToDone(done.toMove);

  const failed = [...picked.failed, ...done.failed];
  if (buildError) failed.push({ label: 'validation build', error: buildError });
  writeReports(added, failed, run.ci);
  sayWhatsNext(added, run.dryRun);
  if (failed.length && !added.length) process.exitCode = 1;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { positional: [], values: {}, lists: {}, bools: new Set() };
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
    } else if (VALUE_FLAGS.includes(name) || LIST_FLAGS.includes(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`--${name} needs a value`);
      if (LIST_FLAGS.includes(name)) (out.lists[name] ??= []).push(v);
      else out.values[name] = v;
    } else throw new Error(`unknown option --${name} (see pnpm add-game --help)`);
  }
  return out;
}

function runOptions(args: Args): Run {
  const has = (flag: string) => args.bools.has(flag);
  const prefix = args.values['r2-prefix'] ?? '';
  if (prefix && !prefix.startsWith(TEST_PREFIX))
    throw new Error(`--r2-prefix must start with ${TEST_PREFIX} (it is only for tests)`);
  return {
    ci: has('ci'),
    dryRun: has('dry-run'),
    prompting: !has('ci') && !has('yes') && (!!process.stdin.isTTY || has('interactive')),
    replace: has('replace'),
    upload: !has('no-upload'),
    build: !has('no-build'),
    prefix,
  };
}

function flagOverrides(args: Args): Overrides {
  const v = args.values;
  const has = (flag: string) => args.bools.has(flag) || undefined;
  return validateOverrides(
    {
      title: v.title,
      aliases: args.lists.alias,
      category: v.category,
      slug: v.slug,
      kind: v.kind,
      thumbnail: v.thumbnail,
      description: v.description,
      subcategory: v.subcategory,
      core: v.core,
      popularLabel: v['popular-label'],
      popular: v.popular !== undefined ? Number(v.popular) : undefined,
      featured: has('featured'),
      hidden: has('hidden'),
      raw: has('raw'),
      renderCheck: args.bools.has('no-render-check') ? false : undefined,
    },
    'command line',
  );
}

function connectR2(data: SiteData, run: Run): R2 | null {
  const { env } = loadR2Env();
  const r2 = env && run.upload ? new R2(env) : null;
  if (run.prefix && !r2) throw new Error('--r2-prefix needs the R2 keys (and no --no-upload)');
  if (!r2 && !run.dryRun)
    console.log(
      env
        ? 'Not uploading (--no-upload): games go to games-upload/.'
        : 'No R2 keys here, so games go to games-upload/ and are uploaded when the pull request is merged.',
    );
  if (env && env.bucket !== data.ownOrigin.bucket)
    console.warn(
      `warning: R2_BUCKET is "${env.bucket}" but workers/game-origin/games.json uses "${data.ownOrigin.bucket}"`,
    );
  return r2;
}

async function pickItems(positional: string[], flags: Overrides, p: Prompter, run: Run): Promise<Picked | null> {
  if (positional.length) return { ...argItems(positional, flags), full: false };
  const inbox = inboxItems(flags);
  if (inbox.items.length || inbox.failed.length) return { ...inbox, full: false };
  if (!run.prompting) {
    console.log(run.ci ? 'games-inbox/ is empty: nothing to do.' : USAGE);
    return null;
  }
  const item = await askForItem(p, flags);
  return item ? { items: [item], failed: [], full: true } : null;
}

function argItems(args: string[], flags: Overrides): Omit<Picked, 'full'> {
  const items: Item[] = [];
  const failed: Failure[] = [];
  for (const arg of args) {
    try {
      items.push({ input: inputFrom(arg), overrides: flags, moveAfter: [], label: arg });
    } catch (e) {
      failed.push({ label: arg, error: (e as Error).message });
    }
  }
  return { items, failed };
}

const NOT_GAMES = /^(readme(\.md)?|thumbs\.db|desktop\.ini)$|\.(png|jpe?g|gif|webp|svg)$/i;

function inboxItems(flags: Overrides): Omit<Picked, 'full'> {
  const items: Item[] = [];
  const failed: Failure[] = [];
  if (!existsSync(INBOX)) return { items, failed };
  const entries = readdirSync(INBOX).filter((e) => e !== 'done' && !e.startsWith('.') && !NOT_GAMES.test(e));
  const withSidecar = new Set<string>();
  for (const e of entries) {
    const abs = path.join(INBOX, e);
    if (/\.json$/i.test(e)) continue;
    const base = statSync(abs).isDirectory() ? e : path.parse(e).name;
    withSidecar.add(base);
    const side = path.join(INBOX, `${base}.json`);
    const label = `games-inbox/${e}`;
    try {
      items.push({
        input: inputFrom(abs),
        overrides: { ...flags, ...sidecar(side) },
        moveAfter: existsSync(side) ? [abs, side] : [abs],
        label,
      });
    } catch (err) {
      failed.push({ label, error: (err as Error).message });
    }
  }
  for (const e of entries.filter((x) => /\.json$/i.test(x) && !withSidecar.has(x.replace(/\.json$/i, '')))) {
    const abs = path.join(INBOX, e);
    items.push({ input: { type: 'json', path: abs }, overrides: flags, moveAfter: [abs], label: `games-inbox/${e}` });
  }
  return { items, failed };
}

function sidecar(file: string): Overrides {
  if (!existsSync(file)) return {};
  const label = relPath(file);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} must be a JSON object!`);
  return validateOverrides(raw as Record<string, unknown>, label);
}

async function askForItem(p: Prompter, flags: Overrides): Promise<Item | null> {
  for (;;) {
    const answer = cleanPath(
      await p.ask('Game .html file, folder, game .json or URL (drag the file here, or Enter to stop)'),
    );
    if (!answer) return null;
    try {
      const input = inputFrom(answer);
      console.log(`  using ${input.type === 'url' ? input.url : input.path}`);
      return { input, overrides: flags, moveAfter: [], label: answer };
    } catch (e) {
      console.log(`  ${(e as Error).message}. Try again.`);
      if (p.ended) return null;
    }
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

async function addItems(picked: Picked, data: SiteData, p: Prompter, run: Run, tx: Tx, r2: R2 | null) {
  const results: Result[] = [];
  const toMove: string[] = [];
  const failed: Failure[] = [];
  for (const item of picked.items) {
    const step = new Tx();
    try {
      const draft = await analyze(item.input, item.overrides, data, { replace: run.replace });
      if (run.prompting) applyAnswers(draft, data, await askUnsure(p, draft, data, item.label, picked.full));
      console.log(`\nworking on ${item.label} …`);
      const res = await finish(draft, data, {
        tx: step,
        r2,
        prefix: run.prefix,
        dryRun: run.dryRun,
        ci: run.ci,
        shotsDir: path.join(WORK, 'shots'),
        today: new Date().toLocaleDateString('sv-SE'),
      });
      tx.include(step);
      results.push(res);
      toMove.push(...item.moveAfter);
      console.log(`\n${consoleReport(res, run.dryRun)}`);
    } catch (e) {
      step.revert();
      data = await loadSiteData();
      failed.push({ label: item.label, error: (e as Error).message });
      console.error(`\n${item.label}: not added: ${(e as Error).message}`);
    }
  }
  return { results, toMove, failed };
}

async function askUnsure(p: Prompter, d: Draft, data: SiteData, label: string, full: boolean): Promise<Overrides> {
  const a: Overrides = {};
  const given = d.overrides;
  console.log(`\n${label}`);
  console.log(`  title:    ${d.title.value}  (${d.title.confidence === 'given' ? 'given' : `from ${d.title.from}`})`);
  console.log(`  category: ${d.category.value}  (${d.category.confidence === 'given' ? 'given' : d.category.from})`);
  console.log(`  slug:     ${d.slug}`);
  if (d.embedType === 'hosted') console.log(`  type:     ${d.kind}${d.cl ? ` (${d.cl.variant})` : ''}`);
  if (d.duplicates.length) console.log(`  woah there: this may already be on the site: ${d.duplicates.join('; ')}`);

  if (d.embedType === 'hosted' && !given.kind && (d.kind === 'unknown' || full)) {
    if (d.kind === 'unknown')
      console.log("  The game wasn't recognised. Pick what kind it is (unknown = generic clean-up only).");
    const kind = await p.choose<Kind>('Game type?', [...KINDS], d.kind);
    if (kind !== d.kind || d.kind === 'unknown') a.kind = kind;
  }
  if (!given.title && (full || d.title.confidence === 'low')) {
    const title = await p.ask('Title', d.title.value);
    if (title !== d.title.value || d.title.confidence === 'low') a.title = title;
  }
  if (!given.category && (full || d.category.confidence === 'low' || a.kind)) {
    const guess = a.kind ? inferCategory(a.kind, d.cl, d.html ?? '', d.src) : d.category;
    a.category = await p.choose<Category>('Category?', NAV_CATEGORIES, guess.value);
  }
  if (!full) return a;

  if (!given.slug && !d.existing) {
    a.slug = await p.askValid('Slug (part of the address; letters, digits and "-")', slugFor(d, data, a), (s) =>
      slugProblem(data, s),
    );
  }
  if (!given.aliases) {
    const names = splitNames(await p.ask('Other names people might search for, separated by commas (optional)'));
    if (names.length) a.aliases = names;
  }
  if (!given.thumbnail) {
    const thumbnail = await p.askValid('Thumbnail image URL or file (optional, Enter to skip)', '', (value) =>
      loadThumbnail(cleanPath(value), d.slug).then(
        () => null,
        (e: Error) => e.message,
      ),
    );
    if (thumbnail) a.thumbnail = cleanPath(thumbnail);
  }
  if (given.featured === undefined && (await p.yesNo('Feature it in the home page spotlight?'))) {
    a.featured = true;
    if (!given.description) {
      const description = await p.ask('Short description for the spotlight (optional)');
      if (description) a.description = description;
    }
  }
  if (given.popular === undefined) {
    const rank = await p.askValid('Add it to "most popular"? Type its rank (1 = top), or Enter to skip', '', (r) =>
      /^[1-9]\d*$/.test(r) ? null : `"${r}" isn't a whole number from 1`,
    );
    if (rank) a.popular = Number(rank);
  }
  return a;
}

function validationBuild(): string | null {
  console.log('\nrunning the validation build (pnpm build) this may take a bit …');
  const r = spawnSync('pnpm build', { cwd: ROOT, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) {
    console.log('build ok!');
    return null;
  }
  const output = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  const errors = output
    .split('\n')
    .filter((l) => /error|invalid|fail|✘|expected/i.test(l))
    .slice(-15)
    .join('\n');
  return errors || output.slice(-3000);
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

type Line = [string, string];

const rel = (file: string | null) => (file ? relPath(file) : '');

function howSure(g: Guess<unknown>) {
  if (g.confidence === 'given') return `(set by ${g.from})`;
  if (g.confidence === 'high') return `(from ${g.from})`;
  if (g.confidence === 'medium') return `(from ${g.from}; probably right)`;
  return `(guessed from ${g.from}: please check)`;
}

function cleanupSummary(r: Result): string[] {
  const counts = new Map<string, number>();
  for (const c of r.changes) {
    const d = c.detail.replace(/: .*$/, '');
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return [...counts].map(([d, n]) => (n > 1 ? `${d} (×${n})` : d));
}

function renderVerdict(render: RenderOutcome): string {
  if (render.ok) return 'renders';
  if (render.blank) return 'stayed blank';
  if (render.sdkErrors.length) return 'ad-SDK errors';
  return `failed (${render.error ?? 'error'})`;
}

const FIX_E_NOTE: Record<FixE, string> = {
  'stub-works': '; ad-SDK stub works',
  'kept-original': '; kept the original ad SDK (it broke with the stub)',
  'both-failed': '',
};

function renderLine(r: Result): string {
  if (r.render)
    return `${renderVerdict(r.render)}${r.fixE ? FIX_E_NOTE[r.fixE] : ''} (screenshot ${r.render.screenshot})`;
  if (r.urlCheck) return `URL ${r.urlCheck.detail}`;
  return 'skipped';
}

function uploadedSummary(uploaded: Uploaded[]): string {
  const sent = uploaded.filter((u) => !u.skipped).length;
  const already = uploaded.length - sent;
  const differ = uploaded.filter((u) => u.differs).length;
  const differNote = differ ? `, ${differ} of them differ from ours and were left as they are` : '';
  return `${sent} file(s) to R2${already ? ` (${already} shared mirror file(s) were already there${differNote})` : ''}`;
}

function hostedDetails(r: Result): Line[] {
  const d = r.draft;
  const variant = d.cl && d.kindFrom === 'the classifier' ? ` (${d.cl.variant})` : '';
  const lines: Line[] = [
    ['game type', `${d.kind}${variant}, from ${d.kindFrom}`],
    ['hosted at', `${r.hostedUrl} (${r.origin === 'own' ? 'its own origin' : 'the shared play origin'})`],
  ];
  if (r.clashes.length) {
    const clashes = r.clashes.map((c) => `${c.path} (${c.names.join(', ')})`).join('; ');
    lines.push(['saves', `would clash with ${clashes}, so it gets its own origin`]);
  }
  for (const m of r.moves.filter((x) => !x.problem))
    lines.push(['moved', `${m.path} to its own origin too (${m.file})`]);
  const cleanup = cleanupSummary(r);
  lines.push([
    'clean-up',
    cleanup.length ? cleanup.join(', ') : d.raw ? 'none (--raw: uploaded exactly as-is)' : 'nothing needed',
  ]);
  if (r.floating.length) lines.push(['floating', `still loads ${r.floating.join(', ')} (may change at any time)`]);
  if (r.uploaded.length) lines.push(['uploaded', uploadedSummary(r.uploaded)]);
  if (r.staged.length) {
    const mirror = r.stagedMirror ? ` (+ a list of ${r.stagedMirror} mirror file(s) it needs)` : '';
    lines.push([
      'upload later',
      `${r.staged.length} file(s) in games-upload/${d.slug}/${mirror}; uploaded to R2 when merged into next`,
    ]);
  }
  if (d.skippedFiles.length)
    lines.push(['not uploaded', `${d.skippedFiles.join(', ')} (service workers are never uploaded)`]);
  return lines;
}

function details(r: Result): Line[] {
  const d = r.draft;
  return [
    ['file', rel(r.file)],
    ['title', `${d.title.value} ${howSure(d.title)}`],
    ...(d.extra.aliases ? [['aliases', d.extra.aliases.join(', ')] as Line] : []),
    ['category', `${d.category.value} ${howSure(d.category)}`],
    ['slug', `${d.slug} (from ${d.slugFrom})`],
    ...(d.embedType === 'hosted' ? hostedDetails(r) : [['embed', `${d.embedType} ${d.src}`] as Line]),
    ...d.notes.map((n): Line => ['note', n]),
    ['render check', renderLine(r)],
  ];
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

function prBody(results: Result[], failed: Failure[], runUrl: string | null): string {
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

function workflowRunUrl(): string | null {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  return GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : null;
}

function writeReports(added: Result[], failed: Failure[], ci: boolean) {
  mkdirSync(WORK, { recursive: true });
  const body = added.length
    ? prBody(added, failed, workflowRunUrl())
    : `## Nothing was added\n\n${failed.map((f) => `- **${f.label}**: ${f.error}`).join('\n')}\n`;
  writeFileSync(path.join(WORK, 'report.md'), body);
  if (!ci) return;
  const slugs = added.map((r) => r.draft.slug).join('-');
  writeFileSync(path.join(WORK, 'pr-title.txt'), added.length ? prTitle(added) : '');
  writeFileSync(path.join(WORK, 'pr-body.md'), body);
  writeFileSync(path.join(WORK, 'slugs.txt'), slugs.slice(0, 60));
  if (added.some((r) => r.draft.flags.length) || failed.length) writeFileSync(path.join(WORK, 'needs-input'), 'yes\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
}

function sayWhatsNext(added: Result[], dryRun: boolean) {
  if (dryRun) {
    console.log('\n(dry run: nothing was uploaded or written)');
    return;
  }
  if (!added.length) return;
  console.log(`\nDone: ${added.length} game(s) added. Check them with pnpm dev, then commit.`);
  if (added.some((r) => r.staged.length))
    console.log('Commit games-upload/ too: it is uploaded to R2 when the pull request is merged into next.');
  if (added.some((r) => r.origin === 'own'))
    console.log(
      'A game got its own origin: run pnpm game-origin:deploy when you publish (for devs only if your just adding a game dw about this',
    );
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

  async ask(question: string, fallback = ''): Promise<string> {
    this.output.write('\n');
    return this.read(question, fallback);
  }

  async askValid(
    question: string,
    fallback: string,
    problemWith: (answer: string) => string | null | Promise<string | null>,
  ): Promise<string> {
    for (;;) {
      const answer = await this.ask(question, fallback);
      const problem = answer === fallback ? null : await problemWith(answer);
      if (!problem) return answer;
      this.output.write(`  ${problem}. Try again.\n`);
    }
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
    const a = await this.ask(`${question} (y/n)`, fallback ? 'y' : 'n');
    return a.toLowerCase().startsWith('y');
  }

  close() {
    this.rl?.close();
  }

  private async read(question: string, fallback: string): Promise<string> {
    if (this.ended) return fallback;
    const prompt = `${question}${fallback ? ` [${fallback}]` : ''}: `;
    const line = this.input.isTTY ? await this.readTty(prompt) : await this.readPiped(prompt);
    if (line === null) this.ended = true;
    return line?.trim() || fallback;
  }

  private readTty(prompt: string): Promise<string | null> {
    return new Promise((resolve) => {
      const rl = createInterface({ input: this.input, output: this.output, terminal: true });
      let answered = false;
      rl.on('SIGINT', () => {
        rl.close();
        this.output.write('\n');
        process.exit(130);
      });
      rl.on('close', () => {
        if (answered) return;
        answered = true;
        this.output.write('\n');
        resolve(null);
      });
      rl.question(prompt, (answer) => {
        answered = true;
        rl.close();
        resolve(answer);
      });
    });
  }

  private async readPiped(prompt: string): Promise<string | null> {
    this.listenToPipe();
    this.output.write(prompt);
    const line = this.lines.length
      ? this.lines.shift()!
      : this.ended
        ? null
        : await new Promise<string | null>((resolve) => (this.waiting = resolve));
    this.output.write(`${line ?? ''}\n`);
    return line;
  }

  private listenToPipe() {
    if (this.rl) return;
    this.rl = createInterface({ input: this.input, terminal: false });
    this.rl.on('line', (line) => {
      const waiting = this.waiting;
      this.waiting = null;
      if (waiting) waiting(line);
      else this.lines.push(line);
    });
    this.rl.on('close', () => {
      this.ended = true;
      this.waiting?.(null);
      this.waiting = null;
    });
  }
}

main().catch(async (e) => {
  await closeBrowser().catch(() => {});
  console.error(String(e?.message ?? e));
  process.exit(1);
});
