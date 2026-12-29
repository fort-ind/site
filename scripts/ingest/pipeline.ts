import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { getText } from '../lib/http.ts';
import {
  classify,
  clashNames,
  extractRefs,
  metaInfo,
  normName,
  pinning,
  scanStorage,
  type Classification,
} from '../lib/wrapper.ts';
import { OWN_ORIGIN_FILE, WRANGLER_FILE, hostnameSafe, ownOriginUrl, wranglerConfig } from '../game-origin/lib.ts';
import { HOSTED_INDEX, normUrl, signalAssets, writeHostedIndex, type HostedIndex } from '../normalize-games/hosted.ts';
import { GH_MIRROR_KEY, repoInfo, resolveCommit } from '../normalize-games/mirror.ts';
import {
  FIX_F_PINS,
  blockedGhRefs,
  fixFPins,
  normalizeWrapper,
  type Change,
  type FixFRepo,
  type Normalized,
} from '../normalize-games/transforms.ts';
import { defaultGamePath, type Category } from '../../src/lib/categories.ts';
import { KINDS, gameSchema, type GameData, type Kind } from '../../src/lib/game-schema.ts';
import {
  NAV_CATEGORIES,
  ROM_EXT,
  coreForRom,
  htmlWrapper,
  inferCategory,
  inferTitle,
  lastPart,
  makeSlug,
  romWrapper,
  titleFromUrl,
  uniqueSlug,
  type Guess,
} from './infer.ts';
import { SERVICE_WORKER, stageGame, uploadGame, type R2, type Uploaded } from './r2.ts';
import { checkUrl, renderHosted, renderSeconds, type RenderOutcome } from './render.ts';
import {
  GAMES_DIR,
  PUBLIC_DIR,
  SLUG_RE,
  entrySlug,
  findGame,
  listFiles,
  relPath,
  takenNames,
  takenPaths,
  takenSlugs,
  type GameFile,
  type SiteData,
  type Tx,
} from './site-data.ts';
import type { Progress } from './ui.ts';

export type Input =
  | { type: 'file'; path: string }
  | { type: 'folder'; path: string }
  | { type: 'url'; url: string }
  | { type: 'json'; path: string };

export type Overrides = Partial<{
  title: string;
  aliases: string[];
  category: Category;
  subcategory: string;
  slug: string;
  thumbnail: string;
  description: string;
  featured: boolean;
  popular: number;
  popularLabel: string;
  order: number;
  hidden: boolean;
  footer: boolean;
  kind: Kind;
  raw: boolean;
  renderCheck: boolean;
  core: string;
}>;

export type Flag = { field: string; reason: string };

export type Draft = {
  embedType: 'hosted' | 'iframe' | 'swf' | 'link';
  html: string | null;
  files: Map<string, Buffer>;
  skippedFiles: string[];
  cl: Classification | null;
  kind: Kind;
  kindFrom: string;
  title: Guess<string>;
  category: Guess<Category>;
  slug: string;
  slugFrom: string;
  path: string;
  pathFixed: boolean;
  src: string | null;
  height?: number;
  extra: Partial<GameData>;
  existing: GameFile | null;
  raw: boolean;
  renderCheck: boolean;
  flags: Flag[];
  notes: string[];
  duplicates: string[];
  overrides: Overrides;
};

export type FixE = 'stub-works' | 'kept-original' | 'both-failed';

export type Result = {
  draft: Draft;
  game: GameData | null;
  file: string | null;
  hostedUrl: string | null;
  origin: 'shared' | 'own' | null;
  changes: Change[];
  render: RenderOutcome | null;
  urlCheck: { ok: boolean | null; detail: string } | null;
  fixE: FixE | null;
  moves: OriginMove[];
  clashes: { path: string; names: string[] }[];
  uploaded: Uploaded[];
  staged: string[];
  stagedMirror: number;
  floating: string[];
};

export type FinishOptions = {
  tx: Tx;
  r2: R2 | null;
  prefix: string;
  dryRun: boolean;
  ci: boolean;
  shotsDir: string;
  today: string;
  progress: Progress;
};

type FieldRule = 'text' | 'texts' | 'yes-no' | 'rank' | 'order' | 'kind' | 'category' | 'slug';

const OVERRIDE_RULES: Record<keyof Overrides, FieldRule> = {
  title: 'text',
  aliases: 'texts',
  category: 'category',
  subcategory: 'text',
  slug: 'slug',
  thumbnail: 'text',
  description: 'text',
  featured: 'yes-no',
  popular: 'rank',
  popularLabel: 'text',
  order: 'order',
  hidden: 'yes-no',
  footer: 'yes-no',
  kind: 'kind',
  raw: 'yes-no',
  renderCheck: 'yes-no',
  core: 'text',
};

export function validateOverrides(raw: Record<string, unknown>, where: string): Overrides {
  const unknown = Object.keys(raw).filter((k) => !Object.hasOwn(OVERRIDE_RULES, k));
  if (unknown.length)
    throw new Error(
      `${where}: unknown field(s) ${unknown.map((k) => `"${k}"`).join(', ')}. Allowed: ${Object.keys(OVERRIDE_RULES).join(', ')}`,
    );
  const given = Object.entries(raw).filter(([, v]) => v !== undefined);
  for (const [k, v] of given) {
    const problem = fieldProblem(OVERRIDE_RULES[k as keyof Overrides], k, v);
    if (problem) throw new Error(`${where}: ${problem}`);
  }
  return Object.fromEntries(given) as Overrides;
}

const isText = (v: unknown) => typeof v === 'string' && !!v.trim();

function fieldProblem(rule: FieldRule, key: string, v: unknown): string | null {
  switch (rule) {
    case 'yes-no':
      return typeof v === 'boolean' ? null : `"${key}" must be true or false`;
    case 'rank':
      return Number.isInteger(v) && (v as number) >= 1 ? null : `"${key}" must be a whole number from 1`;
    case 'order':
      return Number.isInteger(v) && (v as number) >= 0 ? null : `"${key}" must be a whole number`;
    case 'kind':
      return KINDS.includes(v as Kind) ? null : `"kind" must be one of ${KINDS.join(', ')}`;
    case 'category':
      return NAV_CATEGORIES.includes(v as Category) ? null : `"category" must be one of ${NAV_CATEGORIES.join(', ')}`;
    case 'slug':
      return typeof v === 'string' && SLUG_RE.test(v) ? null : '"slug" must be lowercase letters and digits';
    case 'text':
      return isText(v) ? null : `"${key}" must be text`;
    case 'texts':
      return Array.isArray(v) && v.length && v.every(isText)
        ? null
        : `"${key}" must be a list of text, like ["one", "two"]`;
  }
}

export function slugProblem(data: SiteData, slug: string): string | null {
  if (!SLUG_RE.test(slug)) return '"slug" must be lowercase letters and digits';
  return takenSlugs(data).has(slug) ? `the slug "${slug}" is already taken` : null;
}

export function inputFrom(arg: string): Input {
  if (/^https?:\/\//i.test(arg)) return { type: 'url', url: arg };
  const abs = path.resolve(arg);
  if (!existsSync(abs)) throw new Error(`can't find "${arg}"`);
  if (statSync(abs).isDirectory()) {
    if (!existsSync(path.join(abs, 'index.html'))) throw new Error(`the folder "${arg}" has no index.html`);
    return { type: 'folder', path: abs };
  }
  if (/\.json$/i.test(abs)) return { type: 'json', path: abs };
  if (/\.html?$/i.test(abs)) return { type: 'file', path: abs };
  throw new Error(`"${arg}" is not an .html file, a folder, a game .json file or a URL`);
}

export async function analyze(input: Input, ov: Overrides, data: SiteData, opts: { replace: boolean }): Promise<Draft> {
  let s = withRomPage(await readInput(input), ov);
  const cl = s.html ? classify(s.html) : null;
  s = withCodepenSnippet(s, cl, input);

  let { kind, kindFrom } = pickKind(ov, s, cl);
  let title = pickTitle(ov, s, cl);
  let category = pickCategory(ov, s, kind, cl);
  if (!NAV_CATEGORIES.includes(category.value))
    throw new Error(`category "${category.value}" has no section in the nav; use one of ${NAV_CATEGORIES.join(', ')}`);

  const { slug, slugFrom, existing } = pickSlug(title, category, ov, s, data, opts.replace);
  let stored = s.stored;
  if (existing && existing.file !== s.storedFile) {
    const e = existing.data;
    stored = { ...e, ...stored };
    if (!ov.kind && e.kind) {
      kind = e.kind;
      kindFrom = 'the existing game file';
    }
    if (!ov.title) title = given(e.title, 'the existing game file');
    if (!ov.category) category = given(e.category, 'the existing game file');
  }

  const notes = [...s.notes];
  if (opts.replace && !existing && !s.storedFile)
    notes.push(
      `--replace: no existing game has the slug "${slug}", so this is added as a new game (give --slug to pick the one to replace)`,
    );
  const fixedPath = stored.path ?? existing?.data.path;
  const gamePath = fixedPath ?? defaultGamePath(category.value, slug);
  if (!existing && !s.storedFile && takenNames(data).paths.has(gamePath))
    throw new Error(`the page ${gamePath} already exists`);

  const draft: Draft = {
    embedType: s.embedType,
    html: s.html,
    files: s.files,
    skippedFiles: s.skippedFiles,
    cl,
    kind,
    kindFrom,
    title,
    category,
    slug,
    slugFrom,
    path: gamePath,
    pathFixed: !!fixedPath,
    src: s.src,
    height: s.height,
    extra: extraFields(ov, stored),
    existing: existing ?? (s.storedFile ? (data.games.find((g) => g.file === s.storedFile) ?? null) : null),
    raw: ov.raw ?? stored.raw ?? false,
    renderCheck: ov.renderCheck ?? true,
    flags: [],
    notes,
    duplicates: [],
    overrides: ov,
  };
  draft.duplicates = findDuplicates(draft, data, existing, s.storedFile);
  draft.flags = guessFlags(draft);
  return draft;
}

type Source = {
  embedType: Draft['embedType'];
  html: string | null;
  files: Map<string, Buffer>;
  skippedFiles: string[];
  src: string | null;
  height?: number;
  kind: Kind | null;
  core?: string;
  fileName: string | null;
  pageHtml: string;
  urlTitle: Guess<string> | null;
  stored: Partial<GameData>;
  storedFile: string | null;
  notes: string[];
};

function source(fields: Partial<Source>): Source {
  return {
    embedType: 'hosted',
    html: null,
    files: new Map(),
    skippedFiles: [],
    src: null,
    kind: null,
    fileName: null,
    pageHtml: '',
    urlTitle: null,
    stored: {},
    storedFile: null,
    notes: [],
    ...fields,
  };
}

async function readInput(input: Input): Promise<Source> {
  if (input.type === 'url') return readUrl(input.url);
  if (input.type === 'json') return readGameJson(input.path);
  return readHtml(input);
}

const CODEPEN_PEN = /^https?:\/\/codepen\.io\/([^/]+)\/(?:pen|full|details|embed)\/([A-Za-z0-9]+)/i;
const SWF_URL = /\.swf(\?|#|$)/i;

async function readUrl(url: string): Promise<Source> {
  const urlTitle = titleFromUrl(url);
  const pen = url.match(CODEPEN_PEN);
  if (pen) return source({ embedType: 'iframe', src: codepenEmbed(pen[1], pen[2]), urlTitle });
  if (SWF_URL.test(url)) return source({ embedType: 'swf', src: url, kind: 'flash', urlTitle });
  if (ROM_EXT.test(url.split(/[?#]/)[0])) return source({ src: url, kind: 'emulated', urlTitle });
  const page = await getText(url, 2 * 1024 * 1024, 20000);
  const pageHtml = page.text && /<html|<head|<title/i.test(page.text) ? page.text : '';
  const fromPage = pageHtml ? pageTitle(pageHtml) : null;
  return source({ embedType: 'iframe', src: url, pageHtml, urlTitle: fromPage ?? urlTitle });
}

function codepenEmbed(user: string, hash: string) {
  return `https://codepen.io/${user}/embed/${hash}?default-tab=result`;
}

function pageTitle(html: string): Guess<string> | null {
  const meta = metaInfo(html);
  const title = meta.ogTitle ?? (meta.titleGeneric ? null : meta.title);
  return title ? { value: title, confidence: 'medium', from: 'the page title at that URL' } : null;
}

function readGameJson(file: string): Source {
  const label = relPath(file);
  const json = JSON.parse(readFileSync(file, 'utf8'));
  const { embed, path: gamePath, added, ...rest } = json;
  if (!embed?.type || !embed?.src) throw new Error(`${label}: needs an "embed" with "type" and "src"`);
  if (embed.type === 'hosted')
    throw new Error(
      `${label} is already hosted (${embed.src}); to re-upload a game, run pnpm add-game with its .html file and --replace`,
    );
  const known = {
    stored: { ...rest, ...(gamePath ? { path: gamePath } : {}), ...(added ? { added } : {}) },
    storedFile: path.dirname(file) === GAMES_DIR ? file : null,
  };
  if (embed.type === 'rom')
    return source({ ...known, kind: 'emulated', src: embed.src, core: embed.core || undefined });
  if (embed.type === 'html')
    return source({
      ...known,
      html: htmlWrapper({ title: json.title ?? 'game', code: embed.src }),
      notes: ['wrapped the embed code into a page of its own'],
    });
  return source({ ...known, embedType: embed.type, src: embed.src, height: embed.height || undefined });
}

function readHtml(input: { type: 'file' | 'folder'; path: string }): Source {
  const folder = input.type === 'folder';
  const html = readFileSync(folder ? path.join(input.path, 'index.html') : input.path, 'utf8');
  return source({ html, fileName: path.basename(input.path), ...(folder ? folderFiles(input.path, html) : {}) });
}

function folderFiles(dir: string, html: string): Pick<Source, 'files' | 'skippedFiles'> {
  const registered = ((classify(html).details as { serviceWorker?: string[] }).serviceWorker ?? []).map((s) =>
    s.replace(/^\.?\//, ''),
  );
  const files = new Map<string, Buffer>();
  const skippedFiles: string[] = [];
  for (const rel of listFiles(dir)) {
    if (rel === 'index.html') continue;
    if (SERVICE_WORKER.test(rel) || registered.includes(rel)) skippedFiles.push(rel);
    else files.set(rel, readFileSync(path.join(dir, rel)));
  }
  return { files, skippedFiles };
}

function withRomPage(s: Source, ov: Overrides): Source {
  if (s.kind !== 'emulated' || !s.src || s.html) return s;
  const core = ov.core ?? s.core ?? coreForRom(s.src);
  if (!core) throw new Error(`can't tell which emulator core "${s.src}" needs; give it with --core (e.g. --core=nes)`);
  const title = ov.title ?? s.stored.title ?? s.urlTitle?.value ?? 'game';
  return {
    ...s,
    embedType: 'hosted',
    src: null,
    html: romWrapper({ title, rom: s.src, core }),
    notes: [...s.notes, `made an EmulatorJS page for the ROM (core "${core}")`],
  };
}

function withCodepenSnippet(s: Source, cl: Classification | null, input: Input): Source {
  if (cl?.variant !== 'codepen-snippet' || input.type !== 'file') return s;
  const d = cl.details as { user?: string | null; slugHash?: string | null; height?: string | null };
  if (!d.user || !d.slugHash) return s;
  return {
    ...s,
    embedType: 'iframe',
    src: codepenEmbed(d.user, d.slugHash),
    height: Number(d.height) > 0 ? Number(d.height) : s.height,
    notes: [...s.notes, 'turned the CodePen snippet into a plain CodePen iframe (nothing to host here- phew!)'],
  };
}

function given<T>(value: T, from = 'you'): Guess<T> {
  return { value, confidence: 'given', from };
}

function pickKind(ov: Overrides, s: Source, cl: Classification | null): { kind: Kind; kindFrom: string } {
  if (ov.kind) return { kind: ov.kind, kindFrom: 'you' };
  if (s.stored.kind) return { kind: s.stored.kind, kindFrom: 'the game file' };
  return { kind: s.kind ?? (cl?.kind as Kind | undefined) ?? 'html5', kindFrom: 'the classifier' };
}

function pickTitle(ov: Overrides, s: Source, cl: Classification | null): Guess<string> {
  if (ov.title) return given(ov.title);
  if (s.stored.title) return given(s.stored.title, 'the game file');
  if (s.urlTitle) return s.urlTitle;
  if (s.html && cl) return inferTitle(s.html, s.fileName, cl);
  return { value: 'game', confidence: 'low', from: 'nothing' };
}

function pickCategory(ov: Overrides, s: Source, kind: Kind, cl: Classification | null): Guess<Category> {
  if (ov.category) return given(ov.category);
  if (s.stored.category) return given(s.stored.category, 'the game file');
  if (s.embedType === 'swf') return { value: 'flash', confidence: 'high', from: 'it is a Flash file' };
  return inferCategory(kind, cl, s.html ?? s.pageHtml, s.src);
}

function pickSlug(
  title: Guess<string>,
  category: Guess<Category>,
  ov: Overrides,
  s: Source,
  data: SiteData,
  replace: boolean,
): { slug: string; slugFrom: string; existing: GameFile | null } {
  const guessed = makeSlug(title.value);
  const fromFile = s.storedFile ? path.basename(s.storedFile, '.json') : null;
  const wanted = ov.slug ?? s.stored.slug ?? fromFile ?? (replace && findGame(data, guessed) ? guessed : null);
  if (!wanted) {
    const u = uniqueSlug(guessed, category.value, takenNames(data));
    const slugFrom = u.changed ? 'the title; a game with that name already exists, so it got a suffix' : 'the title';
    return { slug: u.slug, slugFrom, existing: null };
  }
  const existing = findGame(data, wanted);
  if (existing && !replace && existing.file !== s.storedFile)
    throw new Error(
      `the slug "${wanted}" is already used by ${relPath(existing.file)}; add --replace to update that game, or pick another --slug`,
    );
  if (!existing && takenSlugs(data).has(wanted))
    throw new Error(`the slug "${wanted}" is already taken; pick another --slug`);
  const slugFrom = ov.slug
    ? 'you'
    : s.stored.slug || s.storedFile
      ? 'the game file'
      : 'the title (matches the game being replaced)';
  return { slug: wanted, slugFrom, existing };
}

const EXTRA_FIELDS = [
  'aliases',
  'subcategory',
  'thumbnail',
  'description',
  'featured',
  'popular',
  'popularLabel',
  'order',
  'hidden',
  'footer',
  'added',
] as const;

function extraFields(ov: Overrides, stored: Partial<GameData>): Partial<GameData> {
  const extra: Record<string, unknown> = {};
  for (const k of EXTRA_FIELDS) {
    const v = (ov as Record<string, unknown>)[k] ?? stored[k];
    if (v !== undefined) extra[k] = v;
  }
  return extra as Partial<GameData>;
}

function findDuplicates(draft: Draft, data: SiteData, existing: GameFile | null, storedFile: string | null): string[] {
  const found: string[] = [];
  const others = data.games.filter((g) => g !== existing && g.file !== storedFile);
  if (draft.src && draft.embedType !== 'hosted')
    for (const g of others)
      if (normUrl(g.data.embed.src) === normUrl(draft.src)) found.push(`${g.data.path} uses the same URL`);
  if (draft.html && draft.embedType === 'hosted') {
    const assets = signalAssets(draft.html);
    for (const [key, entry] of Object.entries(data.hosted.games)) {
      if (key === draft.slug || (existing && entry.path === existing.data.path)) continue;
      const same = entry.assets.filter((a) => assets.includes(a));
      if (same.length) found.push(`${entry.path} loads the same game file (${lastPart(same[0])})`);
    }
  }
  for (const g of others)
    if (titleKey(g.data.title) === titleKey(draft.title.value) && !found.some((d) => d.startsWith(`${g.data.path} `)))
      found.push(`${g.data.path} has the same title`);
  return found;
}

function titleKey(title: string) {
  return normName(title.replace(/\b(the|game)\b/gi, ' ')) || normName(title);
}

function guessFlags(draft: Draft): Flag[] {
  const flags: Flag[] = [];
  if (draft.duplicates.length)
    flags.push({ field: 'duplicate', reason: `this may already be on the site: ${draft.duplicates.join('; ')}` });
  if (draft.embedType === 'hosted' && draft.kind === 'unknown')
    flags.push({
      field: 'kind',
      reason: "kind unknown, please check!: the game type wasn't recognised, so only the generic clean-up was done",
    });
  if (draft.title.confidence === 'low')
    flags.push({ field: 'title', reason: `title guessed from ${draft.title.from}` });
  if (draft.category.confidence === 'low')
    flags.push({ field: 'category', reason: `category is ${draft.category.from}` });
  return flags;
}

export function slugFor(draft: Draft, data: SiteData, answers: Overrides): string {
  const fromTitle = draft.slugFrom.startsWith('the title') && !draft.existing;
  if (!fromTitle || !(answers.title || answers.category)) return draft.slug;
  const category = answers.category ?? draft.category.value;
  return uniqueSlug(makeSlug(answers.title ?? draft.title.value), category, takenNames(data)).slug;
}

export function applyAnswers(draft: Draft, data: SiteData, answers: Overrides) {
  const unflag = (field: string) => (draft.flags = draft.flags.filter((f) => f.field !== field));
  if (answers.kind) {
    draft.kind = answers.kind;
    draft.kindFrom = 'you';
    unflag('kind');
    if (!draft.overrides.category && draft.category.confidence !== 'given')
      draft.category = inferCategory(answers.kind, draft.cl, draft.html ?? '', draft.src);
  }
  if (answers.title) {
    draft.title = given(answers.title);
    unflag('title');
  }
  if (answers.category) {
    draft.category = given(answers.category);
    unflag('category');
  }
  if (answers.slug) {
    const problem = answers.slug === draft.slug ? null : slugProblem(data, answers.slug);
    if (problem) throw new Error(problem);
    draft.slug = answers.slug;
    draft.slugFrom = 'you';
  } else draft.slug = slugFor(draft, data, answers);
  if (!draft.pathFixed) draft.path = defaultGamePath(draft.category.value, draft.slug);
  if (!draft.existing && takenPaths(data).has(draft.path)) throw new Error(`the page ${draft.path} already exists`);
  for (const k of ['aliases', 'thumbnail', 'description', 'featured', 'popular'] as const)
    if (answers[k] !== undefined) (draft.extra as Record<string, unknown>)[k] = answers[k];
}

type HostedPlan = {
  url: string;
  own: boolean;
  wasOwn: boolean;
  html: string;
  clashes: Clash[];
  storage: string[];
  newRepos: FixFRepo[];
  pins: Record<string, string>;
};

export async function finish(draft: Draft, data: SiteData, o: FinishOptions): Promise<Result> {
  const res = emptyResult(draft);
  const file = draft.existing?.file ?? path.join(GAMES_DIR, `${draft.slug}.json`);
  if (!draft.existing && existsSync(file)) throw new Error(`${relPath(file)} already exists; pick another --slug`);
  if (draft.extra.thumbnail) o.progress.step('Getting the thumbnail');
  const thumbnail = draft.extra.thumbnail ? await loadThumbnail(draft.extra.thumbnail, draft.slug) : null;
  if (thumbnail) draft.extra.thumbnail = thumbnail.url;
  const plan = draft.embedType === 'hosted' ? await prepareHosted(draft, data, o, res) : null;
  if (!plan) await checkLink(draft, res, o.progress);
  const embed: GameData['embed'] = plan
    ? { type: 'hosted', src: plan.url }
    : { type: draft.embedType, src: draft.src!, ...(draft.height ? { height: draft.height } : {}) };
  const game = validGame(gameJson(draft, embed, o.today));
  res.game = game;
  res.file = file;
  if (o.dryRun) return res;

  if (plan) {
    await uploadOrStage(draft, o, res, plan, data.site.playUrl);
    if (plan.own) claimOwnOrigin(draft, data, o, res, plan);
  }
  if (thumbnail?.body) o.tx.write(path.join(PUBLIC_DIR, thumbnail.url), thumbnail.body);
  if (draft.extra.popular) shiftPopular(o.tx, data, draft.extra.popular, file);
  o.tx.writeJson(file, game);
  if (plan) {
    await updateHostedIndex(o.tx, data.hosted, draft, plan);
    if (plan.newRepos.length || res.render?.mirror.used.size) updateFixF(o.tx, draft, res.render, plan.newRepos);
  }
  data.games = data.games.filter((g) => g.file !== file);
  data.games.push({ id: path.basename(file, '.json'), file, data: game });
  return res;
}

function emptyResult(draft: Draft): Result {
  return {
    draft,
    game: null,
    file: null,
    hostedUrl: null,
    origin: null,
    changes: [],
    render: null,
    urlCheck: null,
    fixE: null,
    moves: [],
    clashes: [],
    uploaded: [],
    staged: [],
    stagedMirror: 0,
    floating: [],
  };
}

async function prepareHosted(draft: Draft, data: SiteData, o: FinishOptions, res: Result): Promise<HostedPlan> {
  const playUrl = data.site.playUrl;
  o.progress.step('Cleaning it up and checking for save clashes');
  const fixF = await newFixFPins(draft);
  const normalize = (keepScripts: string[] = []) =>
    normalizeWrapper(draft.html!, { playUrl, kind: draft.kind, raw: draft.raw, keepScripts, extraPins: fixF.pins });
  let normalized = normalize();

  const storage = clashNames((await scanStorage(normalized.html)).uses);
  const clashes = findClashes(storage, data.hosted, hostedKey(data, draft) ?? draft.slug);
  const wasOwn = !!data.ownOrigin.games[draft.slug];
  const own = clashes.length > 0 || wasOwn;
  if (own && !hostnameSafe(playUrl, draft.slug))
    throw new Error(
      `"${draft.slug}" must go on its own origin (play-${draft.slug}…), but it can't be used as a hostname; pick a shorter --slug with only a-z, 0-9 and "-"`,
    );
  const url = own ? ownOriginUrl(playUrl, draft.slug) : `${playUrl}/${o.prefix}${draft.slug}/index.html`;
  res.clashes = clashes.map((c) => ({ path: c.path, names: c.names }));
  res.origin = own ? 'own' : 'shared';
  res.hostedUrl = url;

  if (draft.renderCheck) {
    const render = (html: string, why: string) => {
      o.progress.step(why, { seconds: renderSeconds(draft.kind) });
      return renderHosted({
        siteUrl: data.site.siteUrl,
        playUrl,
        gameUrl: url,
        html,
        files: draft.files,
        kind: draft.kind,
        shot: path.join(o.shotsDir, `${draft.slug}.png`),
        extraPins: fixF.pins,
      });
    };
    normalized = await renderCheck(draft, res, normalized, normalize, render);
    const works = !!res.render?.ok;
    o.progress.end(works ? 'Test run: the game works!' : "Test run: something's not right :(", works);
  } else
    draft.flags.push({ field: 'render', reason: 'render check skipped (--no-render-check / "renderCheck": false)' });

  res.changes = normalized.changes;
  res.floating = floatingRefs(normalized.html);
  return { url, own, wasOwn, html: normalized.html, clashes, storage, newRepos: fixF.repos, pins: fixF.pins };
}

async function newFixFPins(draft: Draft): Promise<{ pins: Record<string, string>; repos: FixFRepo[] }> {
  const known = fixFPins();
  const pins: Record<string, string> = {};
  const repos: FixFRepo[] = [];
  for (const ref of blockedGhRefs(draft.html!)) {
    const key = `${ref.user}/${ref.repo}@${ref.ref}`;
    if (known[key] || pins[key]) continue;
    const info = await repoInfo(ref.user, ref.repo);
    const { commit, resolvedFrom } = info.exists
      ? resolveCommit(info.refs, ref.ref)
      : { commit: null, resolvedFrom: 'GitHub repo not found' };
    if (commit) pins[key] = commit;
    if (commit && /no longer exists|no version/.test(resolvedFrom)) draft.notes.push(`${key}: ${resolvedFrom}`);
    if (!commit)
      draft.flags.push({
        field: 'files',
        reason: `it loads files from ${ref.user}/${ref.repo}, annd jsDelivr blocks that and GitHub no longer has that aswell; parts of the game may be missing :(`,
      });
    repos.push({
      jsdelivr: `gh/${key}`,
      user: ref.user,
      repo: ref.repo,
      ref: ref.ref || null,
      repoExists: info.exists,
      commit,
      files: [],
      bytes: 0,
    });
  }
  return { pins, repos };
}

function hostedKey(data: SiteData, draft: Draft): string | null {
  const existingPath = draft.existing?.data.path;
  if (!existingPath) return null;
  return Object.keys(data.hosted.games).find((k) => data.hosted.games[k].path === existingPath) ?? null;
}

type Clash = { key: string; path: string; names: string[]; origin: 'shared' | 'own' };

function findClashes(names: string[], hosted: HostedIndex, exceptKey: string): Clash[] {
  const out: Clash[] = [];
  for (const [key, entry] of Object.entries(hosted.games)) {
    if (key === exceptKey) continue;
    const shared = entry.storage.filter((n) => names.includes(n));
    if (shared.length) out.push({ key, path: entry.path, names: shared, origin: entry.origin });
  }
  return out;
}

async function renderCheck(
  draft: Draft,
  res: Result,
  normalized: Normalized,
  normalize: (keepScripts?: string[]) => Normalized,
  render: (html: string, why: string) => Promise<RenderOutcome>,
): Promise<Normalized> {
  let outcome = await render(normalized.html, 'Test-running the game');
  const stubbed = normalized.changes.filter((c) => c.transform === 'fix-e').map((c) => c.url!);
  if (stubbed.length) {
    res.fixE = 'stub-works';
    if (!outcome.ok) {
      const original = normalize(stubbed);
      const withSdk = await render(original.html, "That didn't work, trying it with its own ad script");
      if (withSdk.ok) {
        normalized = original;
        outcome = withSdk;
        res.fixE = 'kept-original';
        draft.notes.push(
          'kept the original ad SDK script for this game: the game broke with the no-op stub (gotta love that pos)',
        );
      } else {
        res.fixE = 'both-failed';
        outcome = await render(normalized.html, "That didn't work either, one last try without it");
      }
    }
  }
  res.render = outcome;
  if (!outcome.ok) draft.flags.push({ field: 'render', reason: renderProblem(outcome, res.fixE, draft.cl) });
  return normalized;
}

function renderProblem(r: RenderOutcome, fixE: FixE | null, cl: Classification | null): string {
  const what = r.blank
    ? 'the game area stayed blank oh no :('
    : r.sdkErrors.length
      ? `ad-SDK errors (${r.sdkErrors[0]})`
      : (r.error ?? 'it showed an error');
  const both = fixE === 'both-failed' ? ' (with the ad-SDK stub and with the original SDK)' : '';
  return `render check: ${what}${both}.${fixSuggestion(cl)}`;
}

function fixSuggestion(cl: Classification | null): string {
  const v = cl?.variant ?? '';
  if (v === 'flash-dollar1-active') return ' Fix A (stop the extra "$1" Ruffle player) may help.';
  if (v === 'unity-loader-snapshot') return ' Fix B (start Unity after the page loads) may help.';
  if (/^(loader-|html5-construct$)/.test(v)) return ' Fix D (add a <base href> for its files) may help.';
  return '';
}

function floatingRefs(html: string): string[] {
  const out = new Set<string>();
  for (const r of extractRefs(html)) {
    if (!r.url || !/^https?:/.test(r.url) || r.kind === 'link') continue;
    const p = pinning(r.url);
    const floating = !p.pinned && ['branch', 'latest', 'none'].includes(p.how) && p.provider !== 'github-pages';
    if (floating && (p.owner || p.pkg))
      out.add(`${p.owner ? `${p.owner}/${p.repo}` : p.pkg}@${p.ref ?? '(no version)'}`);
  }
  return [...out];
}

async function checkLink(draft: Draft, res: Result, progress: Progress) {
  if (!draft.renderCheck) return;
  progress.step('Checking that the link works');
  res.urlCheck = await checkUrl(draft.src!);
  if (res.urlCheck.ok !== false) return;
  progress.end("The link doesn't respond :(", false);
  draft.flags.push({ field: 'render', reason: `the URL doesn't respond: ${res.urlCheck.detail}` });
}

function gameJson(draft: Draft, embed: GameData['embed'], today: string): Record<string, unknown> {
  const x = draft.extra;
  const fields: Record<string, unknown> = {
    title: draft.title.value,
    aliases: x.aliases,
    category: draft.category.value,
    subcategory: x.subcategory,
    slug: draft.slug,
    path: draft.path,
    thumbnail: x.thumbnail,
    description: x.description,
    embed,
    added: x.added ?? today,
    featured: x.featured,
    popular: x.popular,
    popularLabel: x.popularLabel,
    order: x.order,
    hidden: x.hidden,
    footer: x.footer,
    kind: draft.embedType === 'hosted' ? draft.kind : undefined,
    raw: draft.raw,
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== false && v !== ''),
  );
}

function validGame(game: Record<string, unknown>): GameData {
  const parsed = gameSchema.safeParse(game);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`);
  throw new Error(`the game file would be invalid: ${issues.join('; ')}`);
}

async function uploadOrStage(draft: Draft, o: FinishOptions, res: Result, plan: HostedPlan, playUrl: string) {
  const html = plan.html;
  const mirrorKeys = [...(res.render?.mirror.used ?? [])];
  if (!o.r2) {
    res.staged = stageGame(o.tx, draft.slug, html, draft.files, mirrorKeys);
    res.stagedMirror = mirrorKeys.length;
    if (!draft.renderCheck && /_mirror\//.test(html))
      draft.flags.push({
        field: 'upload',
        reason:
          'it loads files from the db mirror, but without a render check nobody knows which ones; they may be missing after upload just fyi',
      });
    return;
  }
  try {
    const files = new Map([['index.html', Buffer.from(html, 'utf8')], ...draft.files]);
    o.progress.step('Uploading the game', { total: files.size + mirrorKeys.length });
    await uploadGame(
      o.r2,
      o.prefix,
      draft.slug,
      files,
      { keys: mirrorKeys, playUrl, extraPins: plan.pins },
      res.uploaded,
      (count) => o.progress.count(count),
    );
  } catch (e) {
    const message = `upload failed: ${(e as Error).message}`;
    if (!o.ci) throw new Error(message);
    draft.flags.push({ field: 'upload', reason: message });
  }
}

export type OriginMove = { key: string; path: string; file: string | null; src: string | null; problem?: string };

function claimOwnOrigin(draft: Draft, data: SiteData, o: FinishOptions, res: Result, plan: HostedPlan) {
  const games = data.ownOrigin.games;
  if (!plan.wasOwn) {
    const engine = (draft.cl?.details as { engine?: string | null } | undefined)?.engine;
    games[draft.slug] = {
      engine: engine ?? draft.kind,
      clash: plan.clashes.flatMap((c) => c.names.map((n) => `${n} (vs ${c.key})`)),
    };
  }
  if (o.prefix) games[draft.slug].prefix = `${o.prefix}${draft.slug}/`;
  for (const clash of plan.clashes.filter((c) => c.origin === 'shared')) {
    const move = moveToOwnOrigin(o.tx, data, clash, draft.slug);
    res.moves.push(move);
    if (move.problem)
      draft.flags.push({ field: 'origin', reason: `${clash.path} shares storage with this game but ${move.problem}` });
  }
  o.tx.writeJson(OWN_ORIGIN_FILE, data.ownOrigin);
  o.tx.writeJson(WRANGLER_FILE, wranglerConfig(data.ownOrigin, data.site.playUrl));
}

function moveToOwnOrigin(tx: Tx, data: SiteData, clash: Clash, newSlug: string): OriginMove {
  const slug = clash.key.split('/').pop()!;
  const move: OriginMove = { key: clash.key, path: clash.path, file: null, src: null };
  if (!hostnameSafe(data.site.playUrl, slug)) return { ...move, problem: `"${slug}" can't be used as a hostname!` };
  const sameGame = (e: { id: string; data: { slug?: string; path?: string } }) =>
    entrySlug(e) === slug && e.data.path === clash.path;
  const target = data.games.find(sameGame) ?? data.emulators.find(sameGame);
  if (!target) return { ...move, problem: 'it is embedded in a page (src/pages), so it has to be moved by hand :(' };
  const src = ownOriginUrl(data.site.playUrl, slug);
  const json = JSON.parse(readFileSync(target.file, 'utf8'));
  json.embed.src = src;
  tx.writeJson(target.file, json);
  data.ownOrigin.games[slug] = {
    engine: data.hosted.games[clash.key]?.kind ?? 'unknown',
    clash: clash.names.map((n) => `${n} (vs ${newSlug})`),
    ...(clash.key !== slug ? { prefix: `${clash.key}/` } : {}),
  };
  data.hosted.games[clash.key] = { ...data.hosted.games[clash.key], origin: 'own' };
  return { ...move, file: relPath(target.file), src };
}

const IMAGE_TYPES = ['png', 'gif', 'webp', 'svg'];

type Thumbnail = { url: string; body: Buffer | null };

export async function loadThumbnail(value: string, slug: string): Promise<Thumbnail> {
  if (value.startsWith('/') && existsSync(path.join(PUBLIC_DIR, value))) return { url: value, body: null };
  const image = (ext: string, body: Buffer): Thumbnail => ({ url: `/img/games/${slug}.${ext}`, body });
  if (/^https?:\/\//i.test(value)) {
    const r = await fetch(value);
    if (!r.ok) throw new Error(`couldn't download the thumbnail aww  (HTTP ${r.status})`);
    const type = r.headers.get('content-type') ?? '';
    return image(IMAGE_TYPES.find((t) => type.includes(t)) ?? 'jpg', Buffer.from(await r.arrayBuffer()));
  }
  const abs = path.resolve(value);
  if (!existsSync(abs)) throw new Error(`can't find the thumbnail "${value}"`);
  return image(path.extname(abs).slice(1).toLowerCase() || 'png', readFileSync(abs));
}

function shiftPopular(tx: Tx, data: SiteData, rank: number, self: string) {
  const ranked = data.games.filter((g) => g.file !== self && g.data.popular !== undefined);
  if (!ranked.some((g) => g.data.popular === rank)) return;
  for (const g of ranked) {
    if (g.data.popular! < rank) continue;
    const json = JSON.parse(readFileSync(g.file, 'utf8'));
    json.popular += 1;
    g.data.popular = json.popular;
    tx.writeJson(g.file, json);
  }
}

async function updateHostedIndex(tx: Tx, hosted: HostedIndex, draft: Draft, plan: HostedPlan) {
  tx.remember(HOSTED_INDEX);
  if (draft.existing)
    for (const [key, entry] of Object.entries(hosted.games))
      if (entry.path === draft.path && key !== draft.slug) delete hosted.games[key];
  hosted.games[draft.slug] = {
    path: draft.path,
    origin: plan.own ? 'own' : 'shared',
    kind: draft.kind,
    variant: draft.cl?.variant ?? 'unknown',
    storage: plan.storage,
    assets: signalAssets(draft.html!),
  };
  await writeHostedIndex(hosted);
}

type FixFPinsFile = {
  repos: FixFRepo[];
  games: { slug: string; path: string; refs: string[]; reposGone: string[]; renders: boolean }[];
};

function updateFixF(tx: Tx, draft: Draft, render: RenderOutcome | null, newRepos: FixFRepo[]) {
  const pins = JSON.parse(readFileSync(FIX_F_PINS, 'utf8')) as FixFPinsFile;
  for (const r of newRepos) if (!pins.repos.some((x) => x.jsdelivr === r.jsdelivr)) pins.repos.push(r);
  for (const used of render?.mirror.used ?? []) {
    const m = used.match(GH_MIRROR_KEY);
    if (!m) continue;
    const [, user, repoName, commit, file] = m;
    const repo = pins.repos.find((x) => x.user === user && x.repo === repoName && x.commit === commit);
    if (!repo || repo.files.includes(file)) continue;
    repo.files = [...repo.files, file].sort();
    repo.bytes += render!.mirror.files.get(used)?.bytes ?? 0;
  }
  const refs = blockedGhRefs(draft.html!).map((r) => `${r.user}/${r.repo}@${r.ref}`);
  if (refs.length) {
    pins.games = pins.games.filter((g) => g.slug !== draft.slug);
    pins.games.push({
      slug: draft.slug,
      path: draft.path,
      refs,
      reposGone: newRepos.filter((r) => !r.commit).map((r) => `${r.user}/${r.repo}@${r.ref ?? ''}`),
      renders: render?.ok ?? false,
    });
  }
  tx.writeJson(FIX_F_PINS, pins);
}
