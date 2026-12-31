import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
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
import { stripVTControlCharacters } from 'node:util';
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
  takenPaths,
  type SiteData,
} from './ingest/site-data.ts';
import { makeUi, type Choice, type Line, type Ui } from './ingest/ui.ts';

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

class Undo {
  build: ChildProcess | null = null;
  private changes: Tx[] = [];
  private finished = false;

  constructor(ui: Ui) {
    process.on('SIGINT', () => process.exit(130));
    process.on('exit', (code) => {
      if (this.finished) return;
      if (code === 0) process.exitCode = 130;
      if (this.build) killTree(this.build);
      for (const tx of this.changes.reverse()) tx.revert();
      ui.stopped('Stopped: nothing was added to the site.');
    });
  }

  track(tx: Tx): Tx {
    this.changes.push(tx);
    return tx;
  }

  finish() {
    this.finished = true;
  }
}

function killTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else
    try {
      process.kill(-child.pid);
    } catch {}
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.bools.has('help')) {
    console.log(USAGE);
    return;
  }
  const run = runOptions(args);
  const flags = flagOverrides(args);
  const ui = makeUi(run.ci);
  const undo = new Undo(ui);
  try {
    await addGames(args.positional, flags, run, ui, undo);
    undo.finish();
  } catch (e) {
    ui.progress.end(undefined, false);
    ui.say((e as Error).message, 'bad');
    process.exitCode = 1;
  } finally {
    await closeBrowser().catch(() => {});
  }
}

async function addGames(positional: string[], flags: Overrides, run: Run, ui: Ui, undo: Undo) {
  const [data] = await Promise.all([loadSiteData(), ui.open()]);
  const r2 = connectR2(data, run, ui);
  const picked = await pickItems(positional, flags, ui, run);
  if (!picked) return;
  for (const f of picked.failed) ui.say(`${f.label}: ${f.error}`, 'bad');

  const tx = undo.track(new Tx());
  const done = await addItems(picked, data, ui, run, tx, undo, r2);
  await closeBrowser();

  const buildError = done.results.length && !run.dryRun && run.build ? await validationBuild(data, ui, undo) : null;
  if (buildError) {
    tx.revert();
    ui.block('The build failed :( so nothing was added (files were put back :p)', buildError.split('\n'), 'bad');
  }
  undo.finish();
  const added = buildError ? [] : done.results;
  if (added.length && !run.dryRun) moveToDone(done.toMove);

  const failed = [...picked.failed, ...done.failed];
  if (buildError) failed.push({ label: 'validation build', error: buildError });
  writeReports(added, failed, run.ci);
  if (failed.length && !added.length) process.exitCode = 1;
  await sayWhatsNext(added, run.dryRun, ui);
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

function connectR2(data: SiteData, run: Run, ui: Ui): R2 | null {
  const { env } = loadR2Env();
  const r2 = env && run.upload ? new R2(env) : null;
  if (run.prefix && !r2) throw new Error('--r2-prefix needs the R2 keys (and no --no-upload)');
  if (!r2 && !run.dryRun)
    ui.say(
      env
        ? 'Not uploading (--no-upload): games go to games-upload/.'
        : 'No R2 keys here, so games go to games-upload/ and are uploaded when the pull request is merged.',
    );
  if (env && env.bucket !== data.ownOrigin.bucket)
    ui.say(`R2_BUCKET is "${env.bucket}" but workers/game-origin/games.json uses "${data.ownOrigin.bucket}"`, 'warn');
  return r2;
}

async function pickItems(positional: string[], flags: Overrides, ui: Ui, run: Run): Promise<Picked | null> {
  if (positional.length) return { ...argItems(positional, flags), full: false };
  const inbox = inboxItems(flags);
  if (inbox.items.length || inbox.failed.length) return { ...inbox, full: false };
  if (!run.prompting) {
    ui.say(run.ci ? 'games-inbox/ is empty: nothing to do.' : USAGE);
    return null;
  }
  const item = await askForItem(ui, flags);
  if (!item) await ui.close('No game picked, so nothing was added. bye!');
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

async function askForItem(ui: Ui, flags: Overrides): Promise<Item | null> {
  const answer = cleanPath(await ui.askForGame((a) => problemWith(() => inputFrom(cleanPath(a)))));
  if (!answer) return null;
  const input = inputFrom(answer);
  return {
    input,
    overrides: flags,
    moveAfter: [],
    label: input.type === 'url' ? input.url : path.basename(input.path),
  };
}

function problemWith(check: () => unknown): string | null {
  try {
    check();
    return null;
  } catch (e) {
    return (e as Error).message;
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

async function addItems(picked: Picked, data: SiteData, ui: Ui, run: Run, tx: Tx, undo: Undo, r2: R2 | null) {
  const results: Result[] = [];
  const toMove: string[] = [];
  const failed: Failure[] = [];
  for (const [i, item] of picked.items.entries()) {
    const step = undo.track(new Tx());
    const number = picked.items.length > 1 ? `[${i + 1}/${picked.items.length}] ` : '';
    try {
      ui.progress.step(`${number}Having a look at ${item.label}`);
      const draft = await analyze(item.input, item.overrides, data, { replace: run.replace });
      ui.progress.end();
      if (run.prompting) applyAnswers(draft, data, await askUnsure(ui, draft, data, picked.full));
      const res = await finish(draft, data, {
        tx: step,
        r2,
        prefix: run.prefix,
        dryRun: run.dryRun,
        ci: run.ci,
        shotsDir: path.join(WORK, 'shots'),
        today: new Date().toLocaleDateString('sv-SE'),
        progress: ui.progress,
      });
      ui.progress.end();
      tx.include(step);
      results.push(res);
      toMove.push(...item.moveAfter);
      showResult(ui, res, run.dryRun);
    } catch (e) {
      ui.progress.end(undefined, false);
      step.revert();
      data = await loadSiteData();
      failed.push({ label: item.label, error: (e as Error).message });
      ui.say(`${item.label} was not added: ${(e as Error).message}`, 'bad');
    }
  }
  return { results, toMove, failed };
}

const KIND_HINTS: Record<Kind, string> = {
  flash: 'Ruffle or a .swf',
  emulated: 'a console or DOS game in an emulator',
  port: 'a native game made to run in the browser',
  unity: 'Unity WebGL',
  html5: 'a normal browser game',
  loader: 'a tiny page that downloads the real game',
  unknown: 'no idea: only the generic clean-up',
};

function kindChoices(guess: Kind): Choice<Kind>[] {
  return KINDS.map((k) => ({ value: k, hint: k === guess ? `${KIND_HINTS[k]}, my guess` : KIND_HINTS[k] }));
}

function categoryChoices(guess: Category): Choice<Category>[] {
  return NAV_CATEGORIES.map((c) => ({ value: c, hint: c === guess ? 'my guess' : undefined }));
}

function popularChoices(data: SiteData, d: Draft): Choice<string>[] {
  const ranked = new Map<number, string>();
  for (const g of data.games)
    if (g.data.popular !== undefined && g.file !== d.existing?.file && !ranked.has(g.data.popular))
      ranked.set(g.data.popular, g.data.title);
  const ranks = [...ranked.keys()].sort((a, b) => a - b);
  const last = (ranks.at(-1) ?? 0) + 1;
  return [
    ...ranks.map((r) => ({ value: String(r), label: `#${r}, above ${ranked.get(r)}` })),
    { value: String(last), label: `#${last}, at the end` },
  ];
}

type Extra = 'aliases' | 'thumbnail' | 'featured' | 'popular';

const EXTRAS: (Choice<Extra> & { value: Extra })[] = [
  { value: 'aliases', label: 'Other names people might search for' },
  { value: 'thumbnail', label: 'A thumbnail image' },
  { value: 'featured', label: 'Feature it in the home page spotlight' },
  { value: 'popular', label: 'Add it to "most popular"' },
];

async function askUnsure(ui: Ui, d: Draft, data: SiteData, full: boolean): Promise<Overrides> {
  const a: Overrides = {};
  const given = d.overrides;
  ui.block("Here's what I found", foundLines(d));
  if (d.duplicates.length) ui.say(`woah there: this may already be on the site: ${d.duplicates.join('; ')}`, 'warn');

  if (d.embedType === 'hosted' && !given.kind && (d.kind === 'unknown' || full)) {
    const question =
      d.kind === 'unknown' ? "I don't recognise this game. What kind is it?" : 'What kind of game is it?';
    const kind = await ui.choose(question, kindChoices(d.kind), d.kind);
    if (kind !== d.kind || d.kind === 'unknown') a.kind = kind;
  }
  if (!given.title && (full || d.title.confidence === 'low')) {
    const title = await ui.ask('Title', { fallback: d.title.value });
    if (title !== d.title.value || d.title.confidence === 'low') a.title = title;
  }
  if (!given.category && (full || d.category.confidence === 'low' || a.kind)) {
    const guess = a.kind ? inferCategory(a.kind, d.cl, d.html ?? '', d.src) : d.category;
    a.category = await ui.choose('Which category?', categoryChoices(guess.value), guess.value);
  }
  if (!full) return a;

  if (!given.slug && !d.existing) {
    a.slug = await ui.ask('Slug (the end of its address, and it can NOT be changed later)', {
      fallback: slugFor(d, data, a),
      check: (s) => slugProblem(data, s),
    });
  }
  const choices = EXTRAS.filter((e) => given[e.value] === undefined);
  const extras = choices.length ? await ui.tick('Anything else? (all optional)', choices) : [];
  if (extras.includes('aliases')) {
    const names = splitNames(await ui.ask('Other names, separated by commas'));
    if (names.length) a.aliases = names;
  }
  if (extras.includes('thumbnail')) {
    const thumbnail = await ui.ask('Thumbnail image', {
      example: 'a URL or a file, you can drag it here',
      check: (value) =>
        loadThumbnail(cleanPath(value), d.slug).then(
          () => null,
          (e: Error) => e.message,
        ),
    });
    if (thumbnail) a.thumbnail = cleanPath(thumbnail);
  }
  if (extras.includes('featured')) {
    a.featured = true;
    if (!given.description) {
      const description = await ui.ask('Short description for the spotlight', { example: 'optional' });
      if (description) a.description = description;
    }
  }
  if (extras.includes('popular')) {
    const spots = popularChoices(data, d);
    a.popular = Number(await ui.choose('Where in "most popular"?', spots, spots.at(-1)!.value));
  }
  return a;
}

function foundLines(d: Draft): Line[] {
  const lines: Line[] = [
    ['title', `${d.title.value} (${d.title.confidence === 'given' ? 'given' : `from ${d.title.from}`})`],
    ['category', `${d.category.value} (${d.category.confidence === 'given' ? 'given' : d.category.from})`],
    ['slug', d.slug],
  ];
  if (d.embedType === 'hosted') lines.push(['type', `${d.kind}${d.cl ? ` (${d.cl.variant})` : ''}`]);
  return lines;
}

async function validationBuild(data: SiteData, ui: Ui, undo: Undo): Promise<string | null> {
  ui.progress.step('Building the whole site to make sure nothing broke');
  const child = spawn('pnpm build', { cwd: ROOT, shell: true, detached: process.platform !== 'win32' });
  undo.build = child;
  let output = '';
  let stage: 'start' | 'pages' | 'search' = 'start';
  const read = (chunk: string) => {
    output += stripVTControlCharacters(chunk);
    const pages = output.match(/[├└]─ /g)?.length ?? 0;
    if (stage === 'start' && pages) {
      stage = 'pages';
      ui.progress.step('Making every page', { total: takenPaths(data).size });
    }
    if (stage === 'pages') ui.progress.count(pages);
    if (stage === 'pages' && /Running Pagefind/i.test(output)) {
      stage = 'search';
      ui.progress.step('Updating the search');
    }
  };
  child.stdout.setEncoding('utf8').on('data', read);
  child.stderr.setEncoding('utf8').on('data', read);
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  undo.build = null;
  if (status === 0) {
    ui.progress.end();
    return null;
  }
  ui.progress.end(undefined, false);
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

const rel = (file: string | null) => (file ? relPath(file) : '');

type Detail = [name: string, value: string];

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

function hostedDetails(r: Result): Detail[] {
  const d = r.draft;
  const variant = d.cl && d.kindFrom === 'the classifier' ? ` (${d.cl.variant})` : '';
  const lines: Detail[] = [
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

function details(r: Result): Detail[] {
  const d = r.draft;
  return [
    ['file', rel(r.file)],
    ['title', `${d.title.value} ${howSure(d.title)}`],
    ...(d.extra.aliases ? [['aliases', d.extra.aliases.join(', ')] as Detail] : []),
    ['category', `${d.category.value} ${howSure(d.category)}`],
    ['slug', `${d.slug} (from ${d.slugFrom})`],
    ...(d.embedType === 'hosted' ? hostedDetails(r) : [['embed', `${d.embedType} ${d.src}`] as Detail]),
    ...d.notes.map((n): Detail => ['note', n]),
    ['render check', renderLine(r)],
  ];
}

function showResult(ui: Ui, r: Result, dryRun: boolean) {
  const d = r.draft;
  ui.block(`${dryRun ? 'Would add' : 'Adding'} "${d.title.value}" → ${d.path}`, details(r), dryRun ? 'info' : 'good');
  if (d.flags.length)
    ui.block(
      'Please check',
      d.flags.map((f) => `- ${f.reason}`),
      'warn',
    );
  if (dryRun && r.game) ui.block('The game file would be', JSON.stringify(r.game, null, 2).split('\n'));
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
    for (const [k, v] of details(r)) out.push(`| ${k} | ${v.replace(/[\\|<]/g, '\\$&')} |`);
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

async function sayWhatsNext(added: Result[], dryRun: boolean, ui: Ui) {
  if (dryRun) return ui.close('Dry run: nothing was uploaded or written.');
  if (!added.length) return ui.close('Nothing was added.');
  const next = ['Check it with pnpm dev, then commit.'];
  if (added.some((r) => r.staged.length))
    next.push('Commit games-upload/ too: it is uploaded to R2 when the pull request is merged into next.');
  if (added.some((r) => r.origin === 'own'))
    next.push(
      'A game got its own origin: run pnpm game-origin:deploy when you publish (for devs only, if you are just adding a game dw about this)',
    );
  ui.block("What's next", next);
  await ui.close(`Done: ${added.length} ${added.length === 1 ? 'game' : 'games'} added!`, true);
}

main().catch((e) => {
  console.error(String(e?.message ?? e));
  process.exit(1);
});
