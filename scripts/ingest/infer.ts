import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { distance } from 'fastest-levenshtein';
import { toSlug } from '../lib/common.ts';
import {
  extractRefs,
  metaInfo,
  normName,
  stripCl,
  ugsConfig,
  type Classification,
  type RefKind,
} from '../lib/wrapper.ts';
import { defaultGamePath, type Category } from '../../src/lib/categories.ts';

export type Confidence = 'given' | 'high' | 'medium' | 'low';
export type Guess<T> = { value: T; confidence: Confidence; from: string };

export const NAV_CATEGORIES: Category[] = ['html', 'codepen', 'flash', 'retro', 'minecraft'];

const FILE_EXT =
  /(\.(html?|swf|json|js|zip|7z|data|unityweb|wasm|br|gz|nes|gba|gbc?|sfc|smc|n64|z64|v64|nds|md|gen|sms|gg|iso|bin))+$/i;

function similarity(a: string, b: string) {
  const x = normName(a);
  const y = normName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.85;
  return Math.max(0, 1 - distance(x, y) / Math.max(x.length, y.length));
}

export function lastPart(url: string): string {
  const last = url.split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? url;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function prettyName(name: string): string {
  return name
    .replace(FILE_EXT, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_.+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(^|\s)([a-z])/g, (_, s: string, c: string) => s + c.toUpperCase());
}

function fileBaseName(name: string, signals: string[]): { name: string; stripped: boolean } {
  const base = name.replace(/\.(html?|json)$/i, '');
  const stripped = /^cl[-_ ]?/i.test(base) ? stripCl(base) : null;
  if (!stripped) return { name: base, stripped: false };
  const best = (candidate: string) => signals.reduce((m, s) => Math.max(m, similarity(candidate, s)), 0);
  return best(base) > best(stripped) ? { name: base, stripped: false } : { name: stripped, stripped: true };
}

const ASSET_SOURCES: Partial<Record<RefKind, string>> = {
  swf: 'the SWF file name',
  rom: 'the ROM file name',
  unity: 'the Unity build file name',
  fetch: 'the loaded page URL',
};

function assetNames(html: string): { from: string; value: string }[] {
  return extractRefs(html).flatMap((r) => {
    const from = ASSET_SOURCES[r.kind];
    const value = r.url ?? r.raw;
    return from && !/ruffle|emulatorjs|loader\.js|\$1/i.test(value) ? [{ from, value }] : [];
  });
}

function codepenTitle(html: string): string {
  const $ = cheerio.load(html);
  return $('.codepen').first().attr('data-pen-title')?.trim() || $('.codepen a').first().text().trim();
}

export function inferTitle(html: string, fileName: string | null, cl: Classification): Guess<string> {
  const meta = metaInfo(html);
  if (cl.variant === 'codepen-snippet') {
    const pen = codepenTitle(html);
    if (pen) return { value: pen, confidence: 'high', from: 'the CodePen pen title' };
  }
  if (meta.ogTitle) return { value: meta.ogTitle, confidence: 'high', from: 'og:title' };
  if (meta.title && !meta.titleGeneric) return { value: meta.title, confidence: 'medium', from: 'the page <title>' };
  const gameName = (cl.details as { gameName?: string | null }).gameName;
  if (gameName?.trim()) return { value: gameName, confidence: 'medium', from: 'EJS_gameName' };
  const ugsName = ugsConfig(html)?.name?.trim();
  if (ugsName) return { value: ugsName, confidence: 'medium', from: 'the game name in its config' };
  if (meta.h1 && meta.h1.length < 80) return { value: meta.h1, confidence: 'medium', from: 'the page heading' };
  const assets = assetNames(html);
  if (assets.length) return { value: prettyName(lastPart(assets[0].value)), confidence: 'low', from: assets[0].from };
  if (!fileName) return { value: 'Untitled game', confidence: 'low', from: 'nothing in the file' };
  const signals = [meta.title, meta.h1].filter((s): s is string => !!s);
  const base = fileBaseName(fileName, signals);
  return {
    value: prettyName(base.name) || 'Untitled game',
    confidence: 'low',
    from: base.stripped ? 'the file name ("cl" prefix dropped)' : 'the file name',
  };
}

export function inferCategory(
  kind: string,
  cl: Classification | null,
  html: string,
  url: string | null,
): Guess<Category> {
  const text = `${url ?? ''} ${html.slice(0, 200000)}`;
  if (cl?.variant === 'codepen-snippet' || /^https?:\/\/([\w-]+\.)?codepen\.io\/[^/]+\/(pen|embed)\//i.test(url ?? ''))
    return { value: 'codepen', confidence: 'high', from: 'it is a CodePen pen' };
  if (kind === 'flash') return { value: 'flash', confidence: 'high', from: 'it is a Flash game' };
  if (kind === 'emulated') return { value: 'retro', confidence: 'high', from: 'it runs in an emulator' };
  if (kind === 'port') return { value: 'retro', confidence: 'medium', from: 'it is a native game port' };
  if (/hdun\.org\/mc\/|eaglercraft|minecraft/i.test(text))
    return { value: 'minecraft', confidence: 'medium', from: 'it looks like a Minecraft client' };
  if (kind === 'unknown') return { value: 'html', confidence: 'low', from: 'the default (the game type is unknown)' };
  return { value: 'html', confidence: 'medium', from: `the default for ${kind} games` };
}

export function makeSlug(title: string): string {
  let s = toSlug(title.replace(/['’`]/g, '')).replace(/_/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (s.length > 58) s = s.slice(0, 58).replace(/-[^-]*$/, '') || s.slice(0, 58);
  return s || 'game';
}

export function uniqueSlug(
  base: string,
  category: Category,
  taken: { slugs: Set<string>; paths: Set<string> },
): { slug: string; changed: boolean } {
  const free = (s: string) => !taken.slugs.has(s) && !taken.paths.has(defaultGamePath(category, s));
  if (free(base)) return { slug: base, changed: false };
  const withCategory = base.endsWith(`-${category}`) ? base : `${base}-${category}`;
  if (free(withCategory)) return { slug: withCategory, changed: true };
  for (let i = 2; ; i++) if (free(`${withCategory}-${i}`)) return { slug: `${withCategory}-${i}`, changed: true };
}

export function titleFromUrl(url: string): Guess<string> {
  const u = new URL(url);
  const segments = u.pathname.split('/').filter((s) => s && !/^index\.html?$/i.test(s));
  return { value: prettyName(lastPart(segments.pop() ?? u.hostname)), confidence: 'low', from: 'the URL' };
}

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'templates');
const EMULATORJS_VERSION = '4.2.3';
const EMULATORJS_DATA = `https://cdn.emulatorjs.org/${EMULATORJS_VERSION}/data/`;

const CORE_BY_EXT: Record<string, string> = {
  nes: 'nes',
  fds: 'nes',
  unif: 'nes',
  unf: 'nes',
  smc: 'snes',
  sfc: 'snes',
  fig: 'snes',
  swc: 'snes',
  n64: 'n64',
  z64: 'n64',
  v64: 'n64',
  gb: 'gb',
  gbc: 'gb',
  gba: 'gba',
  nds: 'nds',
  md: 'segaMD',
  gen: 'segaMD',
  smd: 'segaMD',
  sms: 'segaMS',
  gg: 'segaGG',
  pce: 'pce',
  ngp: 'ngp',
  ngc: 'ngp',
  ws: 'ws',
  wsc: 'ws',
  col: 'coleco',
  cv: 'coleco',
  a26: 'atari2600',
  a78: 'atari7800',
  lnx: 'lynx',
  j64: 'jaguar',
  jag: 'jaguar',
  vb: 'vb',
  d64: 'vice_x64sc',
  pbp: 'psx',
  chd: 'psx',
  cue: 'psx',
};

export const ROM_EXT = new RegExp(`\\.(${Object.keys(CORE_BY_EXT).join('|')}|zip|7z|bin|iso)$`, 'i');

export function coreForRom(url: string): string | null {
  const ext = url.split(/[?#]/)[0].split('.').pop()?.toLowerCase() ?? '';
  return CORE_BY_EXT[ext] ?? null;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const jsString = (s: string) => JSON.stringify(s).replace(/</g, '\\u003c');

function fillTemplate(name: string, values: Record<string, string>) {
  return readFileSync(path.join(TEMPLATES, name), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    if (!(k in values)) throw new Error(`template value missing: ${k}`);
    return values[k];
  });
}

export function romWrapper(opts: { title: string; rom: string; core: string }): string {
  return fillTemplate('rom.html', {
    title: escapeHtml(opts.title),
    core: jsString(opts.core),
    gameName: jsString(opts.title),
    gameUrl: jsString(opts.rom),
    dataPath: jsString(EMULATORJS_DATA),
    loaderUrl: `${EMULATORJS_DATA}loader.js`,
  });
}

export function htmlWrapper(opts: { title: string; code: string }): string {
  if (/<html[\s>]|<!doctype/i.test(opts.code)) return opts.code;
  return fillTemplate('html.html', { title: escapeHtml(opts.title), code: opts.code.trim() });
}
