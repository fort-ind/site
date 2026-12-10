import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { getText } from '../lib/http.ts';
import {
  clashNames,
  scanStorage,
  classify,
  metaInfo,
  normName,
  pinning,
  extractRefs,
  type Classification,
} from '../lib/wrapper.ts';
import { hostnameSafe, ownOriginUrl, GAME_ORIGIN_DIR, type OwnOriginConfig } from '../game-origin/lib.ts';
import {
  normUrl,
  signalAssets,
  writeHostedIndex,
  type HostedEntry,
  type HostedIndex,
} from '../normalize-games/hosted.ts';
import { repoInfo, resolveCommit } from '../normalize-games/mirror.ts';
import {
  fixFPins,
  normalizeWrapper,
  type FixFRepo,
  blockedGhRefs,
  type Change,
} from '../normalize-games/transforms.ts';
import { defaultGamePath, type Category } from '../../src/lib/categories.ts';
import { gameSchema, KINDS, type GameData, type Kind } from '../../src/lib/game-schema.ts';
import {
  inferCategory,
  inferTitle,
  makeSlug,
  titleFromUrl,
  uniqueSlug,
  NAV_CATEGORIES,
  type Guess,
  ROM_EXT,
  coreForRom,
  htmlWrapper,
  romWrapper,
} from './infer.ts';
import { type R2, stageGame, uploadMirror, type Uploaded } from './r2.ts';
import { checkUrl, renderHosted, type RenderOutcome } from './render.ts';
import {
  GAMES_DIR,
  ROOT,
  gameSlug,
  takenPaths,
  takenSlugs,
  type GameFile,
  type SiteData,
  type Tx,
} from './site-data.ts';
import { execFileSync } from 'node:child_process';

export type Input =
  | { type: 'file'; path: string }
  | { type: 'folder'; path: string }
  | { type: 'url'; url: string }
  | { type: 'json'; path: string };

export const OVERRIDE_FIELDS = [
  'title',
  'category',
  'subcategory',
  'slug',
  'thumbnail',
  'description',
  'featured',
  'popular',
  'popularLabel',
  'order',
  'hidden',
  'footer',
  'kind',
  'raw',
  'renderCheck',
  'core',
] as const;

export type Overrides = Partial<{
  title: string;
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
  input: Input;
  label: string;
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

export type Result = {
  draft: Draft;
  game: GameData | null;
  file: string | null;
  hostedUrl: string | null;
  origin: 'shared' | 'own' | null;
  changes: Change[];
  render: RenderOutcome | null;
  urlCheck: { ok: boolean | null; detail: string } | null;
  fixEStep: 1 | 2 | 3 | null;
  moves: OriginMove[];
  clashes: { path: string; names: string[] }[];
  uploaded: Uploaded[];
  staged: string[];
  stagedMirror: number;
  floating: string[];
  error: string | null;
};

function titleKey(title: string) {
  return normName(title.replace(/\b(the|game)\b/gi, ' ')) || normName(title);
}

function fileOf(url: string) {
  const last = url.split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? url;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const HOSTNAME_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SW_FILE = /(^|\/)(sw|service-worker|serviceworker)\.js$/i;

function walk(dir: string, base = dir, out: string[] = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, base, out);
    else out.push(path.relative(base, abs).replace(/\\/g, '/'));
  }
  return out;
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

export function validateOverrides(raw: Record<string, unknown>, where: string): Overrides {
  const out: Record<string, unknown> = {};
  const bad = Object.keys(raw).filter((k) => !(OVERRIDE_FIELDS as readonly string[]).includes(k));
  if (bad.length)
    throw new Error(
      `${where}: unknown field(s) ${bad.map((b) => `"${b}"`).join(', ')}. Allowed: ${OVERRIDE_FIELDS.join(', ')}`,
    );
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (['featured', 'hidden', 'footer', 'raw', 'renderCheck'].includes(k) && typeof v !== 'boolean')
      throw new Error(`${where}: "${k}" must be true or false`);
    if (['popular', 'order'].includes(k) && (!Number.isInteger(v) || (v as number) < (k === 'order' ? 0 : 1)))
      throw new Error(`${where}: "${k}" must be a whole number${k === 'popular' ? ' from 1' : ''}`);
    if (k === 'kind' && !(KINDS as readonly string[]).includes(v as string))
      throw new Error(`${where}: "kind" must be one of ${KINDS.join(', ')}`);
    if (k === 'category' && !NAV_CATEGORIES.includes(v as Category))
      throw new Error(`${where}: "category" must be one of ${NAV_CATEGORIES.join(', ')}`);
    if (k === 'slug' && !HOSTNAME_SLUG.test(v as string))
      throw new Error(`${where}: "slug" must be lowercase letters and digits`);
    if (
      ['title', 'thumbnail', 'description', 'subcategory', 'popularLabel', 'core'].includes(k) &&
      (typeof v !== 'string' || !v.trim())
    )
      throw new Error(`${where}: "${k}" must be text`);
    out[k] = v;
  }
  return out as Overrides;
}

function codepenEmbed(user: string, hash: string) {
  return `https://codepen.io/${user}/embed/${hash}?default-tab=result`;
}

function given<T>(value: T, from = 'you'): Guess<T> {
  return { value, confidence: 'given', from };
}

export async function analyze(input: Input, ov: Overrides, data: SiteData, opts: { replace: boolean }): Promise<Draft> {
  let html: string | null = null;
  let embedType: Draft['embedType'] = 'hosted';
  let src: string | null = null;
  let height: number | undefined;
  let cl: Classification | null = null;
  let fileName: string | null = null;
  let pageHtml = '';
  const files = new Map<string, Buffer>();
  const skippedFiles: string[] = [];
  const notes: string[] = [];
  let stored: Partial<GameData> = {};
  let storedFile: string | null = null;
  let label: string;
  let urlTitle: Guess<string> | null = null;
  let kind: Kind | null = null;

  if (input.type === 'url') {
    label = input.url;
    const pen = input.url.match(/^https?:\/\/codepen\.io\/([^/]+)\/(?:pen|full|details|embed)\/([A-Za-z0-9]+)/i);
    if (pen) {
      embedType = 'iframe';
      src = codepenEmbed(pen[1], pen[2]);
    } else if (/\.swf(\?|#|$)/i.test(input.url)) {
      embedType = 'swf';
      src = input.url;
      kind = 'flash';
    } else if (ROM_EXT.test(input.url.split(/[?#]/)[0])) {
      kind = 'emulated';
      src = input.url;
    } else {
      embedType = 'iframe';
      src = input.url;
      const page = await getText(input.url, 2 * 1024 * 1024, 20000);
      if (page.text && /<html|<head|<title/i.test(page.text)) {
        pageHtml = page.text;
        const meta = metaInfo(page.text);
        const t = meta.ogTitle ?? (meta.titleGeneric ? null : meta.title);
        if (t) urlTitle = { value: t, confidence: 'medium', from: 'the page title at that URL' };
      }
    }
    urlTitle ??= titleFromUrl(input.url);
  } else if (input.type === 'json') {
    label = path.relative(ROOT, input.path).replace(/\\/g, '/');
    const raw = JSON.parse(readFileSync(input.path, 'utf8'));
    const { embed, path: p, added, ...rest } = raw;
    if (!embed?.type || !embed?.src) throw new Error(`${label}: needs an "embed" with "type" and "src"`);
    stored = { ...rest, ...(p ? { path: p } : {}), ...(added ? { added } : {}) };
    if (path.dirname(input.path) === GAMES_DIR) storedFile = input.path;
    if (embed.type === 'rom') {
      kind = 'emulated';
      src = embed.src;
      if (embed.core && !ov.core) ov = { ...ov, core: embed.core };
    } else if (embed.type === 'html') {
      html = htmlWrapper({ title: raw.title ?? 'game', code: embed.src });
      notes.push('wrapped the embed code into a page of its own');
    } else if (embed.type === 'hosted') {
      throw new Error(
        `${label} is already hosted (${embed.src}); to re-upload a game, run pnpm add-game with its .html file and --replace`,
      );
    } else {
      embedType = embed.type;
      src = embed.src;
      if (embed.height) height = embed.height;
    }
  } else {
    const file = input.type === 'folder' ? path.join(input.path, 'index.html') : input.path;
    label = path.relative(ROOT, input.path).replace(/\\/g, '/') || input.path;
    fileName = path.basename(input.type === 'folder' ? input.path : input.path);
    html = readFileSync(file, 'utf8');
    if (input.type === 'folder') {
      const sw = (classify(html).details as { serviceWorker?: string[] }).serviceWorker ?? [];
      for (const rel of walk(input.path)) {
        if (rel === 'index.html') continue;
        if (SW_FILE.test(rel) || sw.some((s) => rel === s.replace(/^\.?\//, ''))) {
          skippedFiles.push(rel);
          continue;
        }
        files.set(rel, readFileSync(path.join(input.path, rel)));
      }
    }
  }

  if (kind === 'emulated' && src && !html) {
    const core = ov.core ?? coreForRom(src);
    if (!core) throw new Error(`can't tell which emulator core "${src}" needs; give it with --core (e.g. --core=nes)`);
    const title = ov.title ?? stored.title ?? urlTitle?.value ?? 'game';
    html = romWrapper({ title, rom: src, core });
    notes.push(`made an EmulatorJS page for the ROM (core "${core}")`);
    src = null;
    embedType = 'hosted';
  }

  if (html) {
    cl = classify(html);
    if (cl.variant === 'codepen-snippet' && input.type === 'file') {
      const d = cl.details as { user?: string | null; slugHash?: string | null; height?: string | null };
      if (d.user && d.slugHash) {
        embedType = 'iframe';
        src = codepenEmbed(d.user, d.slugHash);
        if (d.height && Number(d.height) > 0) height = Number(d.height);
        notes.push('turned the CodePen snippet into a plain CodePen iframe (nothing to host here- phew!)');
      }
    }
  }

  let kindFrom = 'the classifier';
  if (ov.kind) {
    kind = ov.kind;
    kindFrom = 'you';
  } else if (stored.kind) {
    kind = stored.kind;
    kindFrom = 'the game file';
  } else kind ??= (cl?.kind as Kind) ?? 'html5';

  let title: Guess<string> = ov.title
    ? given(ov.title)
    : stored.title
      ? given(stored.title, 'the game file')
      : (urlTitle ?? (html ? inferTitle(html, fileName, cl!) : { value: 'game', confidence: 'low', from: 'nothing' }));
  let category: Guess<Category> = ov.category
    ? given(ov.category)
    : stored.category
      ? given(stored.category as Category, 'the game file')
      : embedType === 'swf'
        ? { value: 'flash', confidence: 'high', from: 'it is a Flash file' }
        : inferCategory(kind, cl, html ?? pageHtml, src);
  if (!NAV_CATEGORIES.includes(category.value))
    throw new Error(`category "${category.value}" has no section in the nav; use one of ${NAV_CATEGORIES.join(', ')}`);

  const slugs = takenSlugs(data);
  const paths = takenPaths(data);
  let existing: GameFile | null = null;
  let slug: string;
  let slugFrom: string;
  const guessedSlug = makeSlug(title.value);
  const wanted =
    ov.slug ??
    stored.slug ??
    (storedFile ? path.basename(storedFile, '.json') : null) ??
    (opts.replace && data.games.some((g) => gameSlug(g) === guessedSlug) ? guessedSlug : null);
  if (wanted) {
    existing = data.games.find((g) => gameSlug(g) === wanted) ?? null;
    if (existing && !opts.replace && existing.file !== storedFile)
      throw new Error(
        `the slug "${wanted}" is already used by ${path.relative(ROOT, existing.file)}; add --replace to update that game, or pick another --slug`,
      );
    if (!existing && slugs.has(wanted)) throw new Error(`the slug "${wanted}" is already taken; pick another --slug`);
    slug = wanted;
    slugFrom = ov.slug
      ? 'you'
      : stored.slug || storedFile
        ? 'the game file'
        : 'the title (matches the game being replaced)';
  } else {
    const u = uniqueSlug(guessedSlug, category.value, slugs, (s) => defaultGamePath(category.value, s), paths);
    slug = u.slug;
    slugFrom = u.changed ? 'the title (a game with that name already exists, so it got a suffix)' : 'the title';
  }
  if (existing && existing.file !== storedFile) {
    const e = existing.data;
    stored = { ...e, ...stored };
    if (!ov.kind && e.kind) {
      kind = e.kind;
      kindFrom = 'the existing game file';
    }
    if (!ov.title) title = given(e.title, 'the existing game file');
    if (!ov.category) category = given(e.category as Category, 'the existing game file');
  }
  if (opts.replace && !existing && !storedFile)
    notes.push(
      `--replace: no existing game has the slug "${slug}", so this is added as a new game (give --slug to pick the one to replace)`,
    );
  const gamePath = stored.path ?? existing?.data.path ?? defaultGamePath(category.value, slug);
  if (!existing && !storedFile && paths.has(gamePath)) throw new Error(`the page ${gamePath} already exists`);

  const extra: Partial<GameData> = {};
  for (const k of [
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
  ] as const) {
    const v = (ov as Record<string, unknown>)[k] ?? (stored as Record<string, unknown>)[k];
    if (v !== undefined) (extra as Record<string, unknown>)[k] = v;
  }

  const flags: Flag[] = [];
  const duplicates: string[] = [];
  const others = data.games.filter((g) => g !== existing && g.file !== storedFile);
  if (src && embedType !== 'hosted')
    for (const g of others)
      if (normUrl(g.data.embed.src) === normUrl(src)) duplicates.push(`${g.data.path} uses the same URL`);
  if (html && embedType === 'hosted') {
    const assets = signalAssets(html);
    for (const [key, entry] of Object.entries(data.hosted.games)) {
      if (key === slug || (existing && entry.path === existing.data.path)) continue;
      const same = entry.assets.filter((a) => assets.includes(a));
      if (same.length) duplicates.push(`${entry.path} loads the same game file (${fileOf(same[0])})`);
    }
  }
  for (const g of others)
    if (titleKey(g.data.title) === titleKey(title.value) && !duplicates.some((d) => d.startsWith(`${g.data.path} `)))
      duplicates.push(`${g.data.path} has the same title`);
  if (duplicates.length)
    flags.push({ field: 'duplicate', reason: `this may already be on the site: ${duplicates.join('; ')}` });
  if (embedType === 'hosted' && kind === 'unknown')
    flags.push({
      field: 'kind',
      reason: "kind unknown, please check!: the game type wasn't recognised, so only the generic clean-up was done",
    });
  if (title.confidence === 'low') flags.push({ field: 'title', reason: `title guessed from ${title.from}` });
  if (category.confidence === 'low') flags.push({ field: 'category', reason: `category is ${category.from}` });

  const raw = ov.raw ?? stored.raw ?? false;
  return {
    input,
    label,
    embedType,
    html,
    files,
    skippedFiles,
    cl,
    kind,
    kindFrom,
    title,
    category,
    slug,
    slugFrom,
    path: gamePath,
    pathFixed: !!(stored.path ?? existing?.data.path),
    src,
    height,
    extra,
    existing: existing ?? (storedFile ? (data.games.find((g) => g.file === storedFile) ?? null) : null),
    raw,
    renderCheck: ov.renderCheck ?? true,
    flags,
    notes,
    duplicates,
    overrides: ov,
  };
}

export function applyAnswers(draft: Draft, data: SiteData, answers: Overrides) {
  if (answers.kind) {
    draft.kind = answers.kind;
    draft.kindFrom = 'you';
    draft.flags = draft.flags.filter((f) => f.field !== 'kind');
    if (!draft.overrides.category && draft.category.confidence !== 'given')
      draft.category = inferCategory(answers.kind, draft.cl, draft.html ?? '', draft.src);
  }
  if (answers.title) {
    draft.title = given(answers.title);
    draft.flags = draft.flags.filter((f) => f.field !== 'title');
  }
  if (answers.category) {
    draft.category = given(answers.category);
    draft.flags = draft.flags.filter((f) => f.field !== 'category');
  }
  if (answers.slug) {
    draft.slug = answers.slug;
    draft.slugFrom = 'you';
  } else if ((answers.title || answers.category) && draft.slugFrom.startsWith('the title') && !draft.existing) {
    const u = uniqueSlug(
      makeSlug(draft.title.value),
      draft.category.value,
      takenSlugs(data),
      (s) => defaultGamePath(draft.category.value, s),
      takenPaths(data),
    );
    draft.slug = u.slug;
  }
  if (!draft.pathFixed) draft.path = defaultGamePath(draft.category.value, draft.slug);
  for (const k of ['thumbnail', 'description', 'featured', 'popular'] as const)
    if (answers[k] !== undefined) (draft.extra as Record<string, unknown>)[k] = answers[k];
}

function floatingRefs(html: string): string[] {
  const out = new Set<string>();
  for (const r of extractRefs(html)) {
    if (!r.url || !/^https?:/.test(r.url) || r.kind === 'link') continue;
    const p = pinning(r.url);
    if (
      !p.pinned &&
      ['branch', 'latest', 'none'].includes(p.how) &&
      p.provider !== 'github-pages' &&
      (p.owner || p.pkg)
    )
      out.add(`${p.owner ? `${p.owner}/${p.repo}` : p.pkg}@${p.ref ?? '(no version)'}`);
  }
  return [...out];
}

function fixSuggestion(cl: Classification | null): string {
  const v = cl?.variant ?? '';
  if (v === 'flash-dollar1-active') return ' Fix A (stop the extra "$1" Ruffle player) may help.';
  if (v === 'unity-loader-snapshot') return ' Fix B (start Unity after the page loads) may help.';
  if (/^loader-|html5-construct/.test(v)) return ' Fix D (add a <base href> for its files) may help.';
  return '';
}

export type FinishOptions = {
  tx: Tx;
  r2: R2 | null;
  prefix: string;
  dryRun: boolean;
  ci: boolean;
  shotsDir: string;
  today: string;
};

export async function finish(draft: Draft, data: SiteData, o: FinishOptions): Promise<Result> {
  const res: Result = {
    draft,
    game: null,
    file: null,
    hostedUrl: null,
    origin: null,
    changes: [],
    render: null,
    urlCheck: null,
    fixEStep: null,
    moves: [],
    clashes: [],
    uploaded: [],
    staged: [],
    stagedMirror: 0,
    floating: [],
    error: null,
  };
  const playUrl = data.site.playUrl;
  let embed: GameData['embed'];
  let indexEntry: [string, HostedEntry] | null = null;
  const newPins: Record<string, string> = {};
  const newRepos: FixFRepo[] = [];

  if (draft.embedType === 'hosted') {
    const html = draft.html!;
    const known = fixFPins();
    for (const ref of blockedGhRefs(html)) {
      const key = `${ref.user}/${ref.repo}@${ref.ref}`;
      if (known[key] || newPins[key]) continue;
      const info = await repoInfo(ref.user, ref.repo);
      const r = info.exists
        ? resolveCommit(info.refs, ref.ref)
        : { commit: null, resolvedFrom: 'GitHub repo not found' };
      if (r.commit) newPins[key] = r.commit;
      if (r.commit && /no longer exists|no version/.test(r.resolvedFrom)) draft.notes.push(`${key}: ${r.resolvedFrom}`);
      if (!r.commit)
        draft.flags.push({
          field: 'files',
          reason: `it loads files from ${ref.user}/${ref.repo}, annd jsDelivr blocks that and GitHub no longer has that aswell; parts of the game may be missing :(`,
        });
      newRepos.push({
        jsdelivr: `gh/${key}`,
        user: ref.user,
        repo: ref.repo,
        ref: ref.ref || null,
        repoExists: info.exists,
        commit: r.commit,
        files: [],
        bytes: 0,
      });
    }
    const norm = (keep: string[]) =>
      normalizeWrapper(html, { playUrl, kind: draft.kind, raw: draft.raw, keepScripts: keep, extraPins: newPins });
    let normalized = norm([]);
    const scan = await scanStorage(normalized.html);
    const names = clashNames(scan.uses);
    const existingKey = draft.existing
      ? (Object.keys(data.hosted.games).find((k) => data.hosted.games[k].path === draft.existing!.data.path) ?? null)
      : null;
    const clashes = findClashes(names, data.hosted, existingKey ?? draft.slug);
    res.clashes = clashes.map((c) => ({ path: c.path, names: c.names }));
    const wasOwn = !!data.ownOrigin.games[draft.slug];
    const own = clashes.length > 0 || wasOwn;
    if (own && !hostnameSafe(playUrl, draft.slug))
      throw new Error(
        `"${draft.slug}" must go on its own origin (play-${draft.slug}…), but it can't be used as a hostname; pick a shorter --slug with only a-z, 0-9 and "-"`,
      );
    const gameUrl = own ? ownOriginUrl(playUrl, draft.slug) : `${playUrl}/${o.prefix}${draft.slug}/index.html`;
    res.origin = own ? 'own' : 'shared';
    res.hostedUrl = gameUrl;

    if (draft.renderCheck) {
      const shot = path.join(o.shotsDir, `${draft.slug}.png`);
      let r = await renderHosted({
        siteUrl: data.site.siteUrl,
        playUrl,
        gameUrl,
        html: normalized.html,
        files: draft.files,
        kind: draft.kind,
        shot,
        extraPins: newPins,
      });
      const stubbed = normalized.changes.filter((c) => c.transform === 'fix-e').map((c) => c.url!);
      if (stubbed.length) {
        res.fixEStep = 1;
        if (!r.ok) {
          const alt = norm(stubbed);
          const r2 = await renderHosted({
            siteUrl: data.site.siteUrl,
            playUrl,
            gameUrl,
            html: alt.html,
            files: draft.files,
            kind: draft.kind,
            shot,
            extraPins: newPins,
          });
          if (r2.ok) {
            normalized = alt;
            r = r2;
            res.fixEStep = 2;
            draft.notes.push(
              'kept the original ad SDK script for this game: the game broke with the no-op stub (gotta love that pos)',
            );
          } else {
            res.fixEStep = 3;
            r = await renderHosted({
              siteUrl: data.site.siteUrl,
              playUrl,
              gameUrl,
              html: normalized.html,
              files: draft.files,
              kind: draft.kind,
              shot,
              extraPins: newPins,
            });
          }
        }
      }
      res.render = r;
      if (!r.ok)
        draft.flags.push({
          field: 'render',
          reason: `render check: ${r.blank ? 'the game area stayed blank oh no :(' : r.sdkErrors.length ? `ad-SDK errors (${r.sdkErrors[0]})` : (r.error ?? 'it showed an error')}${res.fixEStep === 3 ? ' (with the ad-SDK stub and with the original SDK)' : ''}.${fixSuggestion(draft.cl)}`,
        });
    } else
      draft.flags.push({ field: 'render', reason: 'render check skipped (--no-render-check / "renderCheck": false)' });

    res.changes = normalized.changes;
    res.floating = floatingRefs(normalized.html);

    if (!o.dryRun) {
      const mirrorKeys = [...(res.render?.mirror.used ?? [])];
      if (!o.r2) {
        res.staged = stageGame(o.tx, draft.slug, normalized.html, draft.files, mirrorKeys);
        res.stagedMirror = mirrorKeys.length;
        if (!draft.renderCheck && /_mirror\//.test(normalized.html))
          draft.flags.push({
            field: 'upload',
            reason:
              'it loads files from the db mirror, but without a render check nobody knows which ones; they may be missing after upload just fyi',
          });
      } else {
        try {
          const base = `${o.prefix}${draft.slug}/`;
          res.uploaded.push(await o.r2.put(`${base}index.html`, Buffer.from(normalized.html, 'utf8')));
          for (const [rel, body] of draft.files) res.uploaded.push(await o.r2.put(`${base}${rel}`, body));
          for (const key of mirrorKeys) res.uploaded.push(await uploadMirror(o.r2, o.prefix, key));
          const bad = res.uploaded.filter((u) => !u.verified);
          if (bad.length) throw new Error(`the uploaded copy of ${bad[0].key} doesn't match`);
        } catch (e) {
          const msg = `upload failed: ${(e as Error).message}`;
          if (!o.ci) throw new Error(msg);
          draft.flags.push({ field: 'upload', reason: msg });
        }
      }
      if (own) {
        const cfg = data.ownOrigin;
        if (!wasOwn)
          cfg.games[draft.slug] = {
            engine: String((draft.cl?.details as { engine?: string | null })?.engine ?? draft.kind),
            clash: clashes.flatMap((c) => c.names.map((n) => `${n} (vs ${c.key})`)),
          };
        if (o.prefix) cfg.games[draft.slug].prefix = `${o.prefix}${draft.slug}/`;
        for (const c of clashes.filter((x) => x.origin === 'shared')) {
          const move = moveToOwnOrigin(o.tx, data, c, draft.slug, cfg);
          res.moves.push(move);
          if (move.problem)
            draft.flags.push({
              field: 'origin',
              reason: `${c.path} shares storage with this game but ${move.problem}`,
            });
        }
        syncGameOrigin(o.tx, cfg);
      }
    }
    indexEntry = [
      draft.slug,
      {
        path: draft.path,
        origin: own ? 'own' : 'shared',
        kind: draft.kind,
        variant: draft.cl?.variant ?? 'unknown',
        storage: names,
        assets: signalAssets(draft.html!),
      },
    ];
    embed = { type: 'hosted', src: gameUrl };
  } else {
    if (draft.renderCheck) {
      res.urlCheck = await checkUrl(draft.src!);
      if (res.urlCheck.ok === false)
        draft.flags.push({ field: 'render', reason: `the URL doesn't respond: ${res.urlCheck.detail}` });
    }
    embed = { type: draft.embedType, src: draft.src!, ...(draft.height ? { height: draft.height } : {}) };
  }

  const game: Record<string, unknown> = {
    title: draft.title.value,
    category: draft.category.value,
    ...(draft.extra.subcategory ? { subcategory: draft.extra.subcategory } : {}),
    slug: draft.slug,
    path: draft.path,
    ...(draft.extra.thumbnail ? { thumbnail: draft.extra.thumbnail } : {}),
    ...(draft.extra.description ? { description: draft.extra.description } : {}),
    embed,
    added: draft.extra.added ?? o.today,
    ...(draft.extra.featured ? { featured: true } : {}),
    ...(draft.extra.popular ? { popular: draft.extra.popular } : {}),
    ...(draft.extra.popularLabel ? { popularLabel: draft.extra.popularLabel } : {}),
    ...(draft.extra.order !== undefined ? { order: draft.extra.order } : {}),
    ...(draft.extra.hidden ? { hidden: true } : {}),
    ...(draft.extra.footer ? { footer: true } : {}),
    ...(draft.embedType === 'hosted' ? { kind: draft.kind } : {}),
    ...(draft.raw ? { raw: true } : {}),
  };
  const parsed = gameSchema.safeParse(game);
  if (!parsed.success)
    throw new Error(
      `the game file would be invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}`,
    );
  res.game = parsed.data;
  res.file = draft.existing?.file ?? path.join(GAMES_DIR, `${draft.slug}.json`);

  if (!o.dryRun) {
    if (draft.extra.thumbnail)
      res.game.thumbnail = game.thumbnail = await saveThumbnail(o.tx, draft.extra.thumbnail, draft.slug);
    if (draft.extra.popular) shiftPopular(o.tx, data, draft.extra.popular, res.file);
    o.tx.writeJson(res.file, game);
    if (indexEntry) {
      o.tx.remember(path.join(ROOT, 'scripts', 'normalize-games', 'hosted-games.json'));
      if (draft.existing)
        for (const [k, v] of Object.entries(data.hosted.games))
          if (v.path === draft.path && k !== indexEntry[0]) delete data.hosted.games[k];
      data.hosted.games[indexEntry[0]] = indexEntry[1];
      await writeHostedIndex(data.hosted);
    }
    if (newRepos.length || res.render?.mirror.used.size) updateFixF(o.tx, draft, res, newRepos);
    data.games = data.games.filter((g) => g.file !== res.file);
    data.games.push({ id: path.basename(res.file, '.json'), file: res.file, data: res.game });
  }
  return res;
}

async function saveThumbnail(tx: Tx, value: string, slug: string): Promise<string> {
  if (value.startsWith('/')) return value;
  const dir = path.join(ROOT, 'public', 'img', 'games');
  if (/^https?:\/\//i.test(value)) {
    const r = await fetch(value);
    if (!r.ok) throw new Error(`couldn't download the thumbnail aww  (HTTP ${r.status})`);
    const type = r.headers.get('content-type') ?? '';
    const ext = type.includes('png')
      ? 'png'
      : type.includes('gif')
        ? 'gif'
        : type.includes('webp')
          ? 'webp'
          : type.includes('svg')
            ? 'svg'
            : 'jpg';
    tx.write(path.join(dir, `${slug}.${ext}`), Buffer.from(await r.arrayBuffer()));
    return `/img/games/${slug}.${ext}`;
  }
  const abs = path.resolve(value);
  if (!existsSync(abs)) throw new Error(`can't find the thumbnail "${value}"`);
  const ext = path.extname(abs).slice(1).toLowerCase() || 'png';
  tx.write(path.join(dir, `${slug}.${ext}`), readFileSync(abs));
  return `/img/games/${slug}.${ext}`;
}

function shiftPopular(tx: Tx, data: SiteData, rank: number, self: string) {
  const taken = data.games.filter((g) => g.file !== self && g.data.popular !== undefined);
  if (!taken.some((g) => g.data.popular === rank)) return;
  for (const g of taken) {
    if (g.data.popular! < rank) continue;
    const json = JSON.parse(readFileSync(g.file, 'utf8'));
    json.popular += 1;
    g.data.popular = json.popular;
    tx.writeJson(g.file, json);
  }
}

function updateFixF(tx: Tx, draft: Draft, res: Result, newRepos: FixFRepo[]) {
  const file = path.join(ROOT, 'scripts', 'normalize-games', 'fix-f-pins.json');
  const pins = JSON.parse(readFileSync(file, 'utf8'));
  for (const r of newRepos) if (!pins.repos.some((x: FixFRepo) => x.jsdelivr === r.jsdelivr)) pins.repos.push(r);
  for (const used of res.render?.mirror.used ?? []) {
    const m = used.match(/^_mirror\/gh\/([^/]+)\/([^/@]+)@([0-9a-f]{40})\/(.+)$/);
    if (!m) continue;
    const repo = pins.repos.find((x: FixFRepo) => x.user === m[1] && x.repo === m[2] && x.commit === m[3]);
    if (repo && !repo.files.includes(m[4])) {
      repo.files = [...repo.files, m[4]].sort();
      repo.bytes += res.render!.mirror.files.get(used)?.bytes ?? 0;
    }
  }
  const refs = blockedGhRefs(draft.html!).map((r) => `${r.user}/${r.repo}@${r.ref}`);
  if (refs.length) {
    pins.games = pins.games.filter((g: { slug: string }) => g.slug !== draft.slug);
    pins.games.push({
      slug: draft.slug,
      path: draft.path,
      refs,
      reposGone: newRepos.filter((r) => !r.commit).map((r) => `${r.user}/${r.repo}@${r.ref ?? ''}`),
      renders: res.render?.ok ?? false,
    });
  }
  tx.writeJson(file, pins);
}

export type Clash = { key: string; path: string; names: string[]; origin: 'shared' | 'own' };

export function findClashes(names: string[], hosted: HostedIndex, exceptKey: string | null): Clash[] {
  const out: Clash[] = [];
  for (const [key, entry] of Object.entries(hosted.games)) {
    if (key === exceptKey) continue;
    const shared = entry.storage.filter((n) => names.includes(n));
    if (shared.length) out.push({ key, path: entry.path, names: shared, origin: entry.origin });
  }
  return out;
}

export type OriginMove = { key: string; path: string; file: string | null; src: string | null; problem?: string };

export function moveToOwnOrigin(
  tx: Tx,
  data: SiteData,
  clash: Clash,
  newSlug: string,
  cfg: OwnOriginConfig,
): OriginMove {
  const slug = clash.key.split('/').pop()!;
  const playUrl = data.site.playUrl;
  if (!hostnameSafe(playUrl, slug))
    return {
      key: clash.key,
      path: clash.path,
      file: null,
      src: null,
      problem: `"${slug}" can't be used as a hostname!`,
    };
  const game = data.games.find((g) => (g.data.slug ?? g.id) === slug && g.data.path === clash.path);
  const emu = data.emulators.find((e) => (e.data.slug ?? e.id) === slug && e.data.path === clash.path);
  const target = game ?? emu;
  if (!target)
    return {
      key: clash.key,
      path: clash.path,
      file: null,
      src: null,
      problem: 'it is embedded in a page (pages.json), so it has to be moved by hand :(',
    };
  const src = ownOriginUrl(playUrl, slug);
  const json = JSON.parse(readFileSync(target.file, 'utf8'));
  json.embed.src = src;
  tx.writeJson(target.file, json);
  cfg.games[slug] = {
    engine: data.hosted.games[clash.key]?.kind ?? 'unknown',
    clash: clash.names.map((n) => `${n} (vs ${newSlug})`),
    ...(clash.key !== slug ? { prefix: `${clash.key}/` } : {}),
  };
  data.hosted.games[clash.key] = { ...data.hosted.games[clash.key], origin: 'own' };
  return {
    key: clash.key,
    path: clash.path,
    file: path.relative(process.cwd(), target.file).replace(/\\/g, '/'),
    src,
  };
}

export function syncGameOrigin(tx: Tx, cfg: OwnOriginConfig) {
  const gamesFile = path.join(GAME_ORIGIN_DIR, 'games.json');
  const wranglerFile = path.join(GAME_ORIGIN_DIR, 'wrangler.jsonc');
  tx.writeJson(gamesFile, cfg);
  tx.remember(wranglerFile);
  execFileSync(process.execPath, [path.join('node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/game-origin/sync.ts'], {
    stdio: 'pipe',
  });
}
