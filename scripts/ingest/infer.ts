import { distance } from 'fastest-levenshtein';
import * as cheerio from 'cheerio';
import { toSlug } from '../lib/common.ts';
import { extractRefs, metaInfo, normName, stripCl, ugsConfig, type Classification } from '../lib/wrapper.ts';
import type { Category } from '../../src/lib/categories.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type Confidence = 'given' | 'high' | 'medium' | 'low';
export type Guess<T> = { value: T; confidence: Confidence; from: string };

const NAV_CATEGORIES: Category[] = ['html', 'codepen', 'flash', 'retro', 'minecraft'];
export { NAV_CATEGORIES };

function sim(a: string, b: string) {
  const x = normName(a);
  const y = normName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.85;
  return Math.max(0, 1 - distance(x, y) / Math.max(x.length, y.length));
}

export function prettyName(raw: string): string {
  const base = decodeURIComponent(raw)
    .split(/[?#]/)[0]
    .split('/')
    .filter(Boolean)
    .pop()!
    .replace(
      /(\.(html?|swf|json|js|zip|7z|data|unityweb|wasm|br|gz|nes|gba|gbc?|sfc|smc|n64|z64|v64|nds|md|gen|sms|gg|iso|bin))+$/i,
      '',
    );
  return base
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_.+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(^|\s)([a-z])/g, (_, s: string, c: string) => s + c.toUpperCase());
}

export function fileBaseName(name: string, signals: string[]): { name: string; stripped: boolean } {
  const base = name.replace(/\.(html?|json)$/i, '');
  if (!/^cl[-_ ]?/i.test(base)) return { name: base, stripped: false };
  const stripped = stripCl(base);
  if (!stripped) return { name: base, stripped: false };
  const keep = signals.reduce((m, s) => Math.max(m, sim(base, s)), 0);
  const drop = signals.reduce((m, s) => Math.max(m, sim(stripped, s)), 0);
  return keep > drop ? { name: base, stripped: false } : { name: stripped, stripped: true };
}

function assetNames(html: string): { from: string; value: string }[] {
  const out: { from: string; value: string }[] = [];
  for (const r of extractRefs(html)) {
    const u = r.url ?? r.raw;
    if (r.kind === 'swf') out.push({ from: 'the SWF file name', value: u });
    else if (r.kind === 'rom') out.push({ from: 'the ROM file name', value: u });
    else if (r.kind === 'unity') out.push({ from: 'the Unity build file name', value: u });
    else if (r.kind === 'fetch') out.push({ from: 'the loaded page URL', value: u });
  }
  return out.filter((a) => !/ruffle|emulatorjs|loader\.js|\$1/i.test(a.value));
}

export function inferTitle(html: string, fileName: string | null, cl: Classification): Guess<string> {
  const meta = metaInfo(html);
  const $ = cheerio.load(html);
  const penTitle = $('.codepen').first().attr('data-pen-title')?.trim() || $('.codepen a').first().text().trim();
  if (cl.variant === 'codepen-snippet' && penTitle)
    return { value: penTitle, confidence: 'high', from: 'the CodePen pen title' };
  if (meta.ogTitle) return { value: meta.ogTitle, confidence: 'high', from: 'og:title' };
  const gameName = (cl.details as { gameName?: string | null }).gameName;
  if (meta.title && !meta.titleGeneric) return { value: meta.title, confidence: 'medium', from: 'the page <title>' };
  if (gameName && !/^\s*$/.test(gameName)) return { value: gameName, confidence: 'medium', from: 'EJS_gameName' };
  const ugsName = ugsConfig(html)?.name?.trim();
  if (ugsName) return { value: ugsName, confidence: 'medium', from: 'the game name in its config' };
  if (meta.h1 && meta.h1.length < 80) return { value: meta.h1, confidence: 'medium', from: 'the page heading' };
  const assets = assetNames(html);
  if (assets.length) return { value: prettyName(assets[0].value), confidence: 'low', from: assets[0].from };
  if (fileName) {
    const signals = [meta.title, meta.h1, ...assets.map((a) => prettyName(a.value))].filter((s): s is string => !!s);
    const base = fileBaseName(fileName, signals);
    return {
      value: prettyName(base.name),
      confidence: 'low',
      from: base.stripped ? 'the file name ("cl" prefix dropped)' : 'the file name',
    };
  }
  return { value: 'Untitled game', confidence: 'low', from: 'nothing in the file' };
}

export function inferCategory(
  kind: string,
  cl: Classification | null,
  html: string,
  url: string | null,
): Guess<Category> {
  const text = `${url ?? ''} ${html.slice(0, 200000)}`;
  if (cl?.variant === 'codepen-snippet' || /codepen\.io\/[^/]+\/(pen|embed)\//i.test(url ?? ''))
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
  category: string,
  taken: Set<string>,
  pathFor: (s: string) => string,
  takenPaths: Set<string>,
) {
  const free = (s: string) => !taken.has(s) && !takenPaths.has(pathFor(s));
  if (free(base)) return { slug: base, changed: false };
  const withCat = base.endsWith(`-${category}`) ? base : `${base}-${category}`;
  if (free(withCat)) return { slug: withCat, changed: true };
  for (let i = 2; ; i++) if (free(`${withCat}-${i}`)) return { slug: `${withCat}-${i}`, changed: true };
}

export function titleFromUrl(url: string): Guess<string> {
  const u = new URL(url);
  const segs = u.pathname
    .split('/')
    .filter(Boolean)
    .filter((s) => !/^index\.html?$/i.test(s));
  const last = segs.pop() ?? u.hostname;
  return { value: prettyName(last), confidence: 'low', from: 'the URL' };
}

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'templates');

export const EMULATORJS_VERSION = '4.2.3';
export const EMULATORJS_DATA = `https://cdn.emulatorjs.org/${EMULATORJS_VERSION}/data/`;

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

function fill(template: string, values: Record<string, string>) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    if (!(k in values)) throw new Error(`template value missing: ${k}`);
    return values[k];
  });
}

export function romWrapper(opts: { title: string; rom: string; core: string }): string {
  return fill(readFileSync(path.join(TEMPLATES, 'rom.html'), 'utf8'), {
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
  return fill(readFileSync(path.join(TEMPLATES, 'html.html'), 'utf8'), {
    title: escapeHtml(opts.title),
    code: opts.code.trim(),
  });
}
