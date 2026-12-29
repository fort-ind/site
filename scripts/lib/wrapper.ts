import * as cheerio from 'cheerio';
import vm from 'node:vm';
import { getText } from './http.ts';

export type RefKind =
  | 'base'
  | 'script'
  | 'stylesheet'
  | 'swf'
  | 'rom'
  | 'bios'
  | 'emulator-data'
  | 'unity'
  | 'fetch'
  | 'iframe'
  | 'image'
  | 'media'
  | 'font'
  | 'data'
  | 'server'
  | 'link'
  | 'other';

export type Ref = {
  raw: string;
  url: string | null;
  relative: boolean;
  viaBase?: boolean;
  kind: RefKind;
  context: string;
};

export type Pinning = {
  provider: string;
  owner?: string;
  repo?: string;
  pkg?: string;
  ref: string | null;
  pinned: boolean;
  how: 'commit' | 'version' | 'tag' | 'branch' | 'latest' | 'none' | 'n/a';
  path?: string;
};

export type Classification = {
  kind: 'flash' | 'emulated' | 'port' | 'unity' | 'loader' | 'html5' | 'unknown';
  variant: string;
  details: Record<string, unknown>;
};

const ASSET_EXT =
  'js|mjs|css|swf|json|wasm|data|unityweb|br|gz|zip|7z|rar|nes|gba|gb|gbc|sfc|smc|n64|z64|v64|nds|iso|bin|cue|chd|pbp|md|gen|sms|gg|a26|a78|lnx|jag|j64|col|rom|png|jpg|jpeg|gif|svg|webp|ico|mp3|ogg|wav|m4a|mp4|webm|xml|html|htm|pck|mem|bundle|txt|ttf|otf|woff|woff2|exe|img|dsk|adf|z80|tap|d64|part\\d*';

const ROM_EXT =
  /\.(nes|gba|gb|gbc|sfc|smc|n64|z64|v64|nds|iso|bin|cue|chd|pbp|md|gen|sms|gg|a26|a78|lnx|jag|j64|col|7z|zip|rar|dsk|adf|d64|tap)(\?|$)/i;

const GOOGLE_JSAPI = /^(https?:)?\/\/www\.google\.com\/jsapi(\?|$)/i;
const CODEPEN_ASSETS = /^(https?:)?\/\/cpwebassets\.codepen\.io\//i;

export function baseHref(html: string): string | null {
  const m = html.match(/<base\b[^>]*\bhref\s*=\s*(["'])\s*([^"']*?)\s*\1/i);
  return m && m[2] ? m[2] : null;
}

export function resolveRef(raw: string, base: string | null): { url: string | null; relative: boolean } {
  const s = raw.trim().replace(/&amp;/g, '&');
  if (/^(data|blob|javascript|mailto|about):/i.test(s)) return { url: s, relative: false };
  if (/^https?:\/\//i.test(s)) return { url: s, relative: false };
  if (s.startsWith('//')) return { url: 'https:' + s, relative: false };
  if (base) {
    try {
      const b = base.startsWith('//') ? 'https:' + base : base;
      return { url: new URL(s, b).toString(), relative: false };
    } catch {}
  }
  return { url: null, relative: true };
}

export function inlineScripts(html: string): string[] {
  const out: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)(?:<\/script\s*>|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    if (/type\s*=\s*["']?(text\/template|text\/html|application\/json|application\/ld\+json)/i.test(m[1])) continue;
    out.push(m[2]);
  }
  return out;
}

function kindFromUrl(u: string, tagKind: RefKind | null): RefKind {
  const p = u.split('?')[0].toLowerCase();
  if (tagKind && tagKind !== 'other') return tagKind;
  if (p.endsWith('.swf')) return 'swf';
  if (p.endsWith('.css')) return 'stylesheet';
  if (/\.(m?js)$/.test(p)) return 'script';
  if (/\.(png|jpe?g|gif|svg|webp|ico)$/.test(p)) return 'image';
  if (/\.(mp3|ogg|wav|m4a|mp4|webm)$/.test(p)) return 'media';
  if (/\.(ttf|otf|woff2?)$/.test(p)) return 'font';
  if (/\.(unityweb|data|wasm|br|gz|json|pck|mem|bundle|xml)$/.test(p)) return 'data';
  if (ROM_EXT.test(p)) return 'rom';
  if (/\.(html?)$/.test(p)) return 'iframe';
  return 'other';
}

export function extractRefs(html: string): Ref[] {
  const base = baseHref(html);
  const refs: Ref[] = [];
  const seen = new Set<string>();
  const add = (raw: string, kind: RefKind, context: string) => {
    if (!raw) return;
    const r = raw.trim();
    if (!r || r === '#' || r.startsWith('#') || r === '$1' || /^\$\{/.test(r) || r.length > 2000) return;
    const { url, relative } = resolveRef(r, kind === 'base' ? null : base);
    const key = `${kind}|${url ?? r}`;
    if (seen.has(key)) return;
    seen.add(key);
    const viaBase = !!base && kind !== 'base' && !/^([a-z]+:|\/\/)/i.test(r);
    refs.push({ raw: r, url, relative, ...(viaBase ? { viaBase } : {}), kind, context });
  };

  if (base) add(base, 'base', '<base href>');

  const $ = cheerio.load(html, { xml: false });
  $('script[src]').each((_, el) => add($(el).attr('src') ?? '', 'script', '<script src>'));
  $('link[href]').each((_, el) => {
    const rel = ($(el).attr('rel') ?? '').toLowerCase();
    const href = $(el).attr('href') ?? '';
    if (rel.includes('stylesheet')) add(href, 'stylesheet', '<link rel=stylesheet>');
    else if (rel.includes('icon')) add(href, 'image', `<link rel=${rel}>`);
    else if (rel.includes('preload') || rel.includes('prefetch') || rel.includes('modulepreload'))
      add(href, kindFromUrl(href, null), `<link rel=${rel}>`);
    else if (rel.includes('manifest')) add(href, 'data', '<link rel=manifest>');
  });
  $('embed[src]').each((_, el) =>
    add($(el).attr('src') ?? '', kindFromUrl($(el).attr('src') ?? '', null) === 'swf' ? 'swf' : 'other', '<embed src>'),
  );
  $('param').each((_, el) => {
    const name = ($(el).attr('name') ?? '').toLowerCase();
    const v = $(el).attr('value') ?? '';
    if (['movie', 'src', 'data'].includes(name)) add(v, kindFromUrl(v, null), `<param name=${name}>`);
  });
  $('object[data]').each((_, el) =>
    add($(el).attr('data') ?? '', kindFromUrl($(el).attr('data') ?? '', null), '<object data>'),
  );
  $('iframe[src]').each((_, el) => add($(el).attr('src') ?? '', 'iframe', '<iframe src>'));
  $('img[src]').each((_, el) => add($(el).attr('src') ?? '', 'image', '<img src>'));
  $('audio[src], video[src], source[src]').each((_, el) => add($(el).attr('src') ?? '', 'media', '<media src>'));
  $('a[href]').each((_, el) => add($(el).attr('href') ?? '', 'link', '<a href>'));

  const scripts = inlineScripts(html).join('\n;\n');
  const js = (re: RegExp, kind: RefKind, context: string, group = 1) => {
    for (const m of scripts.matchAll(re)) add(m[group], kind, context);
  };
  js(/player\.load\(\s*(["'`])([^"'`]+)\1/g, 'swf', 'player.load()', 2);
  js(/fetch\(\s*(["'`])([^"'`]+)\1/g, 'fetch', 'fetch()', 2);
  js(/EJS_gameUrl\s*=\s*(["'`])([^"'`]+)\1/g, 'rom', 'EJS_gameUrl', 2);
  js(/EJS_biosUrl\s*=\s*(["'`])([^"'`]+)\1/g, 'bios', 'EJS_biosUrl', 2);
  js(/EJS_pathtodata\s*=\s*(["'`])([^"'`]+)\1/g, 'emulator-data', 'EJS_pathtodata', 2);
  js(
    /UnityLoader\.instantiate\(\s*(["'`])[^"'`]*\1\s*,\s*(["'`])([^"'`]+)\2/g,
    'unity',
    'UnityLoader.instantiate()',
    3,
  );
  js(
    /\b(dataUrl|frameworkUrl|codeUrl|loaderUrl|streamingAssetsUrl|symbolsUrl|memoryUrl)\s*[:=]\s*(["'`])([^"'`]+)\2/g,
    'unity',
    'unity config',
    3,
  );
  js(/\bfile\s*:\s*(["'`])([^"'`]+\.(?:zip|7z|img|iso))\1/g, 'rom', 'softs file', 2);
  js(
    /\b(?:new\s+WebSocket|io|io\.connect)\(\s*(["'`])((?:wss?|https?):\/\/[^"'`]+)\1/g,
    'server',
    'websocket/server',
    2,
  );
  js(/serviceWorker\.register\(\s*(["'`])([^"'`]+)\1/g, 'script', 'serviceWorker.register()', 2);

  for (const m of scripts.matchAll(/(["'`])((?:https?:)?\/\/[^"'`\s<>]{4,})\1/g))
    add(m[2], kindFromUrl(m[2], null), 'js string');
  for (const m of scripts.matchAll(
    new RegExp(`(["'\`])([^"'\`\\s<>()]{1,300}\\.(?:${ASSET_EXT}))(\\?[^"'\`\\s]*)?\\1`, 'gi'),
  ))
    add(m[2] + (m[3] ?? ''), kindFromUrl(m[2], null), 'js string');

  for (const m of html.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi)) {
    if (!m[2].startsWith('data:'))
      add(m[2], kindFromUrl(m[2], null) === 'other' ? 'image' : kindFromUrl(m[2], null), 'css url()');
  }
  return refs;
}

export function pinning(url: string): Pinning {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { provider: 'invalid', ref: null, pinned: false, how: 'n/a' };
  }
  const h = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);
  const isSha = (s: string) => /^[0-9a-f]{40}$/i.test(s);
  const isShortSha = (s: string) => /^[0-9a-f]{7,39}$/i.test(s);
  const isExactVer = (s: string) => /^v?\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(s);
  const floatingName = (s: string) => /^(main|master|latest|gh-pages|dev|develop|trunk|HEAD)$/i.test(s);
  if (
    h === 'cdn.jsdelivr.net' ||
    h === 'fastly.jsdelivr.net' ||
    h === 'gcore.jsdelivr.net' ||
    h === 'testingcf.jsdelivr.net'
  ) {
    if (parts[0] === 'gh' && parts.length >= 3) {
      const owner = parts[1];
      const [repo, ref] = parts[2].split('@');
      const path = parts.slice(3).join('/');
      if (!ref) return { provider: 'jsdelivr-gh', owner, repo, ref: null, pinned: false, how: 'none', path };
      if (isSha(ref)) return { provider: 'jsdelivr-gh', owner, repo, ref, pinned: true, how: 'commit', path };
      if (isShortSha(ref) && !floatingName(ref))
        return { provider: 'jsdelivr-gh', owner, repo, ref, pinned: true, how: 'commit', path };
      if (isExactVer(ref)) return { provider: 'jsdelivr-gh', owner, repo, ref, pinned: true, how: 'tag', path };
      if (/^latest$/i.test(ref))
        return { provider: 'jsdelivr-gh', owner, repo, ref, pinned: false, how: 'latest', path };
      return { provider: 'jsdelivr-gh', owner, repo, ref, pinned: false, how: 'branch', path };
    }
    if (parts[0] === 'npm' && parts.length >= 2) {
      let pkg: string;
      let rest: string[];
      if (parts[1].startsWith('@')) {
        pkg = parts[1] + '/' + parts[2];
        rest = parts.slice(3);
      } else {
        pkg = parts[1];
        rest = parts.slice(2);
      }
      const at = pkg.lastIndexOf('@');
      const name = at > 0 ? pkg.slice(0, at) : pkg;
      const ver = at > 0 ? pkg.slice(at + 1) : null;
      const path = rest.join('/');
      if (!ver) return { provider: 'jsdelivr-npm', pkg: name, ref: null, pinned: false, how: 'none', path };
      if (isExactVer(ver)) return { provider: 'jsdelivr-npm', pkg: name, ref: ver, pinned: true, how: 'version', path };
      return {
        provider: 'jsdelivr-npm',
        pkg: name,
        ref: ver,
        pinned: false,
        how: /latest/i.test(ver) ? 'latest' : 'branch',
        path,
      };
    }
  }
  if (
    h === 'rawcdn.githack.com' ||
    h === 'raw.githack.com' ||
    h === 'cdn.statically.io' ||
    h === 'raw.githubusercontent.com'
  ) {
    const off = h === 'cdn.statically.io' ? 1 : 0;
    const owner = parts[off];
    const repo = parts[off + 1];
    let ref = parts[off + 2] ?? null;
    let pathStart = off + 3;
    if (ref === 'refs' && (parts[off + 3] === 'heads' || parts[off + 3] === 'tags')) {
      ref = parts[off + 4] ?? null;
      pathStart = off + 5;
    }
    const path = parts.slice(pathStart).join('/');
    const provider = h.replace(/\./g, '-');
    if (!ref) return { provider, owner, repo, ref, pinned: false, how: 'none', path };
    if (isSha(ref)) return { provider, owner, repo, ref, pinned: true, how: 'commit', path };
    if (isExactVer(ref)) return { provider, owner, repo, ref, pinned: true, how: 'tag', path };
    return { provider, owner, repo, ref, pinned: false, how: 'branch', path };
  }
  if (h.endsWith('.github.io'))
    return {
      provider: 'github-pages',
      owner: h.split('.')[0],
      ref: null,
      pinned: false,
      how: 'none',
      path: u.pathname,
    };
  if (h === 'unpkg.com') {
    const m = u.pathname.match(/^\/((?:@[^/]+\/)?[^/@]+)(?:@([^/]+))?/);
    const ver = m?.[2] ?? null;
    return {
      provider: 'unpkg',
      pkg: m?.[1],
      ref: ver,
      pinned: !!ver && isExactVer(ver),
      how: ver ? (isExactVer(ver) ? 'version' : 'branch') : 'none',
    };
  }
  if (h === 'cdnjs.cloudflare.com') {
    const ver = parts[3] ?? null;
    return { provider: 'cdnjs', pkg: parts[2], ref: ver, pinned: !!ver && /\d/.test(ver), how: 'version' };
  }
  return { provider: h, ref: null, pinned: false, how: 'n/a' };
}

const GENERIC_TITLES =
  /^(really cool flash game|game|games|untitled|document|index|play|loading|html5 game|unity webgl player.*|emulatorjs|slider)$/i;

export function ugsConfig(html: string): { name: string | null; url: string | null; core: string | null } | null {
  const block = html.match(/window\.gameconfig\s*=\s*\{([\s\S]*?)\}/)?.[1];
  if (!block) return null;
  const field = (name: string) =>
    block.match(new RegExp(`\\b${name}\\s*:\\s*(["'])((?:\\\\.|(?!\\1)[^\\\\])*)\\1`))?.[2] ?? null;
  return { name: field('name'), url: field('url'), core: field('core') };
}

export function metaInfo(html: string) {
  const $ = cheerio.load(html);
  const title = $('title').first().text().trim() || null;
  const ogTitle = $('meta[property="og:title"]').attr('content')?.trim() || null;
  const description = $('meta[name="description"]').attr('content')?.trim() || null;
  const ogDescription = $('meta[property="og:description"]').attr('content')?.trim() || null;
  const h1 = $('h1').first().text().trim() || null;
  const comments = [...html.matchAll(/<!--([\s\S]*?)-->/g)]
    .map((m) => m[1].trim())
    .filter(Boolean)
    .slice(0, 5);
  return {
    title,
    titleGeneric: title ? GENERIC_TITLES.test(title) : true,
    ogTitle,
    description,
    ogDescription,
    h1,
    headerComment: comments[0] ?? null,
    comments,
  };
}

function syntaxErrors(scripts: string[]): string[] {
  const errs: string[] = [];
  for (const s of scripts) {
    if (!s.trim()) continue;
    try {
      new vm.Script(s);
    } catch (e) {
      errs.push(String((e as Error).message).slice(0, 200));
    }
  }
  return errs;
}

export function classify(html: string): Classification {
  const refs = extractRefs(html);
  const scriptSrcs = refs.filter((r) => r.kind === 'script').map((r) => r.url ?? r.raw);
  const inl = inlineScripts(html);
  const js = inl.join('\n');
  const base = baseHref(html);
  const has = (re: RegExp) => re.test(html);
  const ids = new Set([...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]));
  const common: Record<string, unknown> = {
    baseHref: base,
    baseTargetOnly: !base && /<base\b[^>]*target/i.test(html),
    headerComment: metaInfo(html).headerComment,
    ugsHeader: /Ultimate Game Stash/i.test(html),
    gadgetModule: (html.match(/<Module\b/gi) ?? []).length,
    gadgetCalls: has(/gadgets\.util|google\.csi/),
    imaLeftovers: has(/imasdk\.googleapis\.com|sdk__advertisement|ima-ad-container/i),
    jsapi: scriptSrcs.some((s) => GOOGLE_JSAPI.test(s)),
    maeExportApis: has(/maeExportApis_/),
    blobScripts: (html.match(/<script[^>]+src=["']blob:/gi) ?? []).length,
    emptyScriptSrc: (html.match(/<script[^>]+src=["']\s*["']/gi) ?? []).length,
    alerts: [...js.matchAll(/\balert\(\s*(["'`])([\s\S]*?)\1\s*\)/g)].map((m) => m[2].slice(0, 300)),
    syntaxErrors: syntaxErrors(inl),
    relativeLinks: refs.filter((r) => r.kind === 'link' && r.relative && !/^#/.test(r.raw)).map((r) => r.raw),
    serviceWorker: [...js.matchAll(/serviceWorker\.register\(\s*(["'`])([^"'`]+)\1/g)].map((m) => m[2]),
  };

  const ruffleSrcs = scriptSrcs.filter((s) => /@ruffle-rs|ruffle-rs\/|\/ruffle(\.min)?\.js(\?|$)/i.test(s));
  const waflash = /createWaflash|waflash/i.test(html);
  const unityHints =
    /UnityLoader\.instantiate|createUnityInstance/.test(js) ||
    scriptSrcs.some((s) => /UnityLoader|UnityProgress|UnityConfig|\.loader\.js|unityFramework/i.test(s)) ||
    /\.unityweb|Unity WebGL Player/i.test(html);
  const isFlash =
    !unityHints &&
    (ruffleSrcs.length > 0 ||
      /RufflePlayer/.test(js) ||
      waflash ||
      refs.some((r) => r.kind === 'swf') ||
      /\.swf\b/i.test(html));
  if (isFlash) {
    const ruffleVersion =
      ruffleSrcs
        .map((s) => s.match(/ruffle@([^/]+)/)?.[1] ?? s.match(/ruffle[-_]?(\d[\w.-]*)/i)?.[1] ?? null)
        .find(Boolean) ?? null;
    const official = ruffleSrcs.every((s) => /@ruffle-rs\/ruffle|unpkg\.com\/@ruffle-rs|ruffle\.rs\//i.test(s));
    const dollar1 = /\.load\(\s*["']\$1["']\s*\)/.test(js);
    const directLoad = [...js.matchAll(/\.load\(\s*["']([^"'$][^"']*\.swf[^"']*)["']\s*\)/g)].map((m) => m[1]);
    const usesRufflePlayer = /RufflePlayer/.test(js);
    const hasEmbed = /<embed\b[^>]*\.swf/i.test(html);
    const hasParam = /<param\b/i.test(html);
    const boxes = ['box-top', 'box-bottom', 'box-left', 'box-right'].filter((b) => ids.has(b));
    const objectOpen = (html.match(/<object\b/gi) ?? []).length;
    const objectClose = (html.match(/<\/object>/gi) ?? []).length;
    const details = {
      ...common,
      player: ruffleSrcs.length || /RufflePlayer/.test(js) ? 'ruffle' : waflash ? 'waflash' : 'unknown',
      ruffleSrcs,
      ruffleVersion,
      ruffleOfficial: ruffleSrcs.length ? official : null,
      dollar1,
      directLoad,
      usesRufflePlayer,
      hasEmbed,
      hasParam,
      hasFlashContainer: ids.has('flash-container'),
      boxes,
      unclosedObject: objectOpen > objectClose,
      swfUrls: refs.filter((r) => r.kind === 'swf').map((r) => r.url ?? r.raw),
    };
    let variant = waflash ? 'flash-waflash' : 'flash-other';
    if (dollar1) {
      const scriptBroken = (common.syntaxErrors as string[]).length > 0;
      const missingBoxes = !ids.has('box-top') || !ids.has('box-bottom');
      variant = scriptBroken || missingBoxes ? 'flash-dollar1-inert' : 'flash-dollar1-active';
      Object.assign(details, {
        dollar1Static: scriptBroken ? 'syntax-error' : missingBoxes ? 'missing-boxes' : 'script-parses-and-boxes-exist',
        needsRuntimeCheck: true,
      });
    } else if (directLoad.length) variant = 'flash-direct-load';
    else if (!usesRufflePlayer && hasEmbed) variant = 'flash-bare-embed';
    return { kind: 'flash', variant, details };
  }

  if (/EJS_/.test(js)) {
    const get = (k: string) => js.match(new RegExp(`${k}\\s*=\\s*(["'\`])([^"'\`]*)\\1`))?.[2] ?? null;
    return {
      kind: 'emulated',
      variant: 'emulated-ejs',
      details: {
        ...common,
        emulator: 'EmulatorJS',
        core: get('EJS_core'),
        gameUrl: get('EJS_gameUrl'),
        biosUrl: get('EJS_biosUrl'),
        pathtodata: get('EJS_pathtodata'),
        gameName: get('EJS_gameName'),
        startOnLoaded: /EJS_startOnLoaded\s*=\s*true/.test(js),
        defaultOptions: /EJS_defaultOptions/.test(js),
        playButton: /PLAY/i.test(html),
      },
    };
  }
  if (/new\s+Emulator\s*\(/.test(js) || /DosBoxLoader/.test(js) || /js-dos|Dos\(\s*document/i.test(html)) {
    const softs = [
      ...js.matchAll(/(\w+)\s*:\s*\{\s*file\s*:\s*(["'])([^"']+)\2\s*,\s*cmd\s*:\s*(["'])([^"']+)\4/g),
    ].map((m) => ({ name: m[1], file: m[3], cmd: m[5] }));
    return {
      kind: 'emulated',
      variant: /DosBoxLoader/.test(js)
        ? 'emulated-emularity-dosbox'
        : /js-dos/i.test(html)
          ? 'emulated-jsdos'
          : 'emulated-emularity',
      details: {
        ...common,
        emulator: /DosBoxLoader/.test(js) ? 'Emularity/em-DOSBox' : 'other',
        softs,
        pc98: /dosbox-x/i.test(js),
        jquery: scriptSrcs.filter((s) => /jquery/i.test(s)),
      },
    };
  }
  if (unityHints) {
    const legacy = /UnityLoader\.instantiate/.test(js);
    const splitParts = /\.part\d|fileParts|partName/i.test(js);
    return {
      kind: 'unity',
      variant: legacy ? 'unity-loader-snapshot' : splitParts ? 'unity-split-parts' : 'unity-create-instance',
      details: {
        ...common,
        generation: legacy ? 'UnityLoader (2017-2019)' : 'createUnityInstance (2020+)',
        manifest: refs.filter((r) => r.kind === 'unity').map((r) => r.url ?? r.raw),
        progressJs: scriptSrcs.filter((s) => /UnityProgress/i.test(s)),
        staleCanvas: /<canvas\b/i.test(html) && /gameContainer|unity-container/i.test(html),
        instantiateBeforeContainer:
          legacy && html.search(/UnityLoader\.instantiate/) < html.search(/id=["'](gameContainer|unity-container)/),
        splitParts,
      },
    };
  }
  if (/var\s+Module\s*=\s*\{/.test(js) || /Module\s*=\s*\{[\s\S]{0,400}(locateFile|preRun|canvas)/.test(js)) {
    const pico8 = /PICO-8 Cartridge|_cartdat|pico8_|p8_/i.test(html);
    return {
      kind: 'port',
      variant: pico8 ? 'port-pico8' : 'port-emscripten',
      details: {
        ...common,
        h1: metaInfo(html).h1,
        idbfs: /IDBFS|EM_FS_|indexedDB/.test(html),
        partsDownload: /\.part\d|fileParts/i.test(js),
      },
    };
  }
  const fetchInject = /fetch\(/.test(js) && /documentElement\.innerHTML|document\.write/.test(js);
  const splitParts = /fileParts|\.part\d/.test(js) && /document\.write|innerHTML|srcdoc|Blob\(/.test(js);
  if (fetchInject || splitParts) {
    return {
      kind: 'loader',
      variant: splitParts ? 'loader-split-parts' : 'loader-fetch-inject',
      details: {
        ...common,
        fetched: refs.filter((r) => r.kind === 'fetch').map((r) => r.url ?? r.raw),
        cacheBuster: /Date\.now\(\)/.test(js),
      },
    };
  }
  if (/class=["']codepen["']/i.test(html) || scriptSrcs.some((s) => CODEPEN_ASSETS.test(s))) {
    const $ = cheerio.load(html);
    const p = $('.codepen').first();
    return {
      kind: 'html5',
      variant: 'codepen-snippet',
      details: {
        ...common,
        user: p.attr('data-user') ?? null,
        slugHash: p.attr('data-slug-hash') ?? null,
        height: p.attr('data-height') ?? null,
        defaultTab: p.attr('data-default-tab') ?? null,
      },
    };
  }
  const engine = /c3runtime|supportcheck\.js|offlineclient\.js|made with construct/i.test(html)
    ? 'construct'
    : /phaser/i.test(scriptSrcs.join(' '))
      ? 'phaser'
      : /pixi(\.min)?\.js/i.test(scriptSrcs.join(' '))
        ? 'pixi'
        : /\.pck\b|godot/i.test(html)
          ? 'godot'
          : /GameMaker|gml_|html5game\//i.test(html)
            ? 'gamemaker'
            : /createjs/i.test(html)
              ? 'createjs'
              : /cocos2d|CCBoot/i.test(html)
                ? 'cocos'
                : /playcanvas/i.test(html)
                  ? 'playcanvas'
                  : null;
  const hasCode = scriptSrcs.length > 0 || inl.some((s) => s.trim().length > 20) || /<canvas|<iframe/i.test(html);
  if (!hasCode) return { kind: 'unknown', variant: 'unknown', details: { ...common } };
  const variant =
    engine === 'construct'
      ? 'html5-construct'
      : base
        ? 'html5-base-tag'
        : common.gadgetModule || common.imaLeftovers || common.gadgetCalls
          ? 'html5-snapshot'
          : 'html5-plain';
  return { kind: 'html5', variant, details: { ...common, engine } };
}

export const KNOWN_LIBS =
  /(^|\/)(jquery|es6-promise|browserfs|phaser|pixi|three|howler|createjs|easeljs|soundjs|preloadjs|tweenjs|lodash|underscore|box2d|matter|p5|socket\.io|localforage|pako|jszip|fflate|hammer|modernizr|require|system|stats|dat\.gui|zepto|bootstrap|popper|gsap|tween|seedrandom|crypto-js|fontfaceobserver)[\w.-]*\.js/i;

export const EXTRA_PATTERNS: { re: RegExp; label: string; recommendation: string }[] = [
  {
    re: /connect\.facebook\.net|fbevents/i,
    label: 'Facebook Pixel (tracker)',
    recommendation: 'recommended: remove (tracker)',
  },
  {
    re: /^https?:\/\/platform\.twitter\.com\/widgets\.js/i,
    label: 'Twitter/X widgets script (third-party embed/tracking)',
    recommendation: 'recommended: remove (not needed by the game)',
  },
  {
    re: /eruda/i,
    label: 'Eruda in-page developer console',
    recommendation: 'recommended: remove (debug tool, not the game)',
  },
  {
    re: /cookieconsent/i,
    label: 'Cookie-consent banner from the original host site',
    recommendation: 'recommended: remove (not the game)',
  },
  {
    re: /cdn-cgi\/challenge-platform/i,
    label: 'Cloudflare bot-challenge script captured in a page snapshot (resolves to a dead jsDelivr path)',
    recommendation: 'recommended: remove (snapshot leftover)',
  },
  {
    re: /^https?:\/\/apis\.google\.com\/js\/(client:)?platform\.js/i,
    label: 'Google platform/sign-in script (snapshot leftover)',
    recommendation: 'recommended: remove (snapshot leftover)',
  },
  {
    re: /^https?:\/\/sdk\.crazygames\.com\//i,
    label: 'CrazyGames SDK (ads/analytics SDK of the original portal)',
    recommendation: 'review: the game may call this API; removal could break it',
  },
  {
    re: /\/st39\/sdk@[^/]+\/ga\.js/i,
    label: 'st39/sdk ga.js: Google Analytics loader (UA-74658229-1) that sends a pageview with the referrer',
    recommendation: 'recommended: remove (tracker)',
  },
  {
    re: /\/st39\/sdk@[^/]+\/api\.js/i,
    label:
      'st39/sdk api.js ("SM 0.1"): injects a floating promo button that links to another games site (sites.google.com/view/classroom6x)',
    recommendation: 'recommended: remove (promo for another site; not the game)',
  },
  {
    re: /\/st39\/sdk@[^/]+\/(sdk|sdkjs)\.js/i,
    label: 'st39/sdk sdk.js: GameMonetize ad SDK (loads DoubleClick / Google IMA video ads)',
    recommendation: 'review: ads (site rule: no ads), but the game may call the SDK API; removal may need a small stub',
  },
  {
    re: /modloader/i,
    label: 'OvO mod loader from Arjun99ab/ovo@main (floating): adds a mod menu and loads third-party mod code',
    recommendation: 'review (third-party mod code that can change at any time; not needed to play)',
  },
];

export const TRACKERS: { re: RegExp; label: string }[] = [
  { re: /^https?:\/\/([\w-]+\.)*googletagmanager\.com\//i, label: 'Google Tag Manager / gtag (analytics tracker)' },
  { re: /^https?:\/\/([\w-]+\.)*google-analytics\.com\//i, label: 'Google Analytics (tracker)' },
  { re: /^https?:\/\/static\.cloudflareinsights\.com\//i, label: 'Cloudflare Web Analytics beacon (tracker)' },
  { re: /s0\.2mdn\.net|doubleclick\.net|googlesyndication\.com|adservice\.google/i, label: 'Google ad serving (ads)' },
  { re: /^https?:\/\/imasdk\.googleapis\.com\//i, label: 'Google IMA ad SDK (ads; covered by normalize transform 3)' },
  { re: /pagead2|adsbygoogle/i, label: 'AdSense (ads)' },
  { re: GOOGLE_JSAPI, label: 'Google jsapi loader (covered by normalize transform 5)' },
];

export type StorageUse = {
  type:
    | 'localStorage'
    | 'sessionStorage'
    | 'indexedDB'
    | 'emscripten-fs'
    | 'localforage'
    | 'cookie'
    | 'service-worker'
    | 'cache-storage';
  name: string;
  where: string;
  note?: string;
};

export function storageUses(code: string, where: string): StorageUse[] {
  const out: StorageUse[] = [];
  const add = (type: StorageUse['type'], name: string, note?: string) => {
    if (!name || name.length > 200) return;
    if (!out.some((o) => o.type === type && o.name === name))
      out.push({ type, name, where, ...(note ? { note } : {}) });
  };
  for (const st of ['localStorage', 'sessionStorage'] as const) {
    for (const m of code.matchAll(
      new RegExp(`${st}\\s*\\.\\s*(?:setItem|getItem|removeItem)\\(\\s*(["'\`])([^"'\`]+)\\1`, 'g'),
    ))
      add(st, m[2]);
    for (const m of code.matchAll(new RegExp(`${st}\\s*\\[\\s*(["'\`])([^"'\`]+)\\1\\s*\\]`, 'g'))) add(st, m[2]);
    for (const m of code.matchAll(new RegExp(`${st}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g'))) {
      if (!/^(setItem|getItem|removeItem|clear|key|length|hasOwnProperty|toString)$/.test(m[1])) add(st, m[1]);
    }
    for (const m of code.matchAll(
      new RegExp(`${st}\\s*\\.\\s*(?:setItem|getItem|removeItem)\\(\\s*([A-Za-z_$][\\w$.]*)\\s*[,)]`, 'g'),
    ))
      add(st, `<dynamic:${m[1]}>`, 'key computed at runtime');
  }
  for (const m of code.matchAll(/indexedDB\s*\.\s*open\(\s*(["'`])([^"'`]+)\1/g)) add('indexedDB', m[2]);
  for (const m of code.matchAll(/indexedDB\s*\.\s*open\(\s*([A-Za-z_$][\w$.]*)/g))
    add('indexedDB', `<dynamic:${m[1]}>`, 'name computed at runtime');
  for (const m of code.matchAll(/FS\.mount\(\s*IDBFS\s*,\s*\{[^}]*\}\s*,\s*(["'`])([^"'`]+)\1/g))
    add('emscripten-fs', m[2]);
  for (const m of code.matchAll(/(EM_FS_[\w/]*)/g)) add('emscripten-fs', m[1]);
  for (const m of code.matchAll(
    /localforage\s*\.\s*(?:config|createInstance)\(\s*\{[^}]*name\s*:\s*(["'`])([^"'`]+)\1/g,
  ))
    add('localforage', m[2]);
  for (const m of code.matchAll(/serviceWorker\s*\.\s*register\(\s*(["'`])([^"'`]+)\1/g)) add('service-worker', m[2]);
  for (const m of code.matchAll(/caches\s*\.\s*open\(\s*(["'`])([^"'`]+)\1/g)) add('cache-storage', m[2]);
  for (const m of code.matchAll(/document\.cookie\s*=\s*(["'`])([^=;"'`]+)=/g)) add('cookie', m[2]);
  return out;
}

export function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/\.(html?|swf|json|js|zip|7z|nes|gba|gb|gbc|sfc|smc|n64|z64|nds|iso|data|unityweb)$/i, '')
    .replace(/\(\d+\)$/, '')
    .replace(/[\s._\-()'’!,&+:]+/g, '')
    .replace(/(v\d+|\d{8,})$/, '');
}

export function stripCl(s: string): string {
  return s.replace(/^cl[-_ ]?/i, '');
}

export function signalTokens(html: string): { source: string; value: string; weight: number }[] {
  const refs = extractRefs(html);
  const meta = metaInfo(html);
  const out: { source: string; value: string; weight: number }[] = [];
  const add = (source: string, value: string | null | undefined, weight: number) => {
    if (!value) return;
    const v = value.trim();
    if (v.length < 2) return;
    out.push({ source, value: v, weight });
  };
  const fileBase = (u: string) => decodeURIComponent(u.split('?')[0].split('/').filter(Boolean).pop() ?? '');
  for (const r of refs) {
    const u = r.url ?? r.raw;
    if (r.kind === 'swf') add('swf', fileBase(u), 1);
    if (r.kind === 'rom') add('rom', fileBase(u), 1);
    if (r.kind === 'unity')
      add('unity', fileBase(u).replace(/\.(json|data|framework|wasm|loader|js|br|gz|unityweb)+$/gi, ''), 0.9);
    if (r.kind === 'fetch') add('fetch', u.split('?')[0], 0.9);
    if (r.kind === 'base') add('base', u, 0.9);
    if (r.kind === 'iframe' && !r.relative) add('iframe', u, 0.9);
    if ((r.kind === 'script' || r.kind === 'data' || r.kind === 'image' || r.kind === 'stylesheet') && !r.relative) {
      const p = pinning(u);
      if (p.repo && !/ruffle|emulatorjs|^emu$/i.test(p.repo))
        add('repo-path', [p.owner, p.repo, ...(p.path ?? '').split('/').slice(0, -1)].filter(Boolean).join('/'), 0.6);
    }
  }
  add('og:title', meta.ogTitle, 0.9);
  add('meta-description', meta.description, 0.4);
  add('h1', meta.h1, 0.6);
  if (!meta.titleGeneric) add('title', meta.title, 0.4);
  return out;
}

export function assetUrlSet(html: string): Set<string> {
  const set = new Set<string>();
  for (const r of extractRefs(html)) {
    if (r.kind === 'link' || r.kind === 'base') continue;
    if (!r.url || !/^https?:\/\/[^/]+\.[^/]+\//i.test(r.url)) continue;
    if (/^https?:\/\/(www\.)?(w3\.org|schema\.org|example\.com|xmlns\.com|purl\.org)\//i.test(r.url)) continue;
    const u = r.url;
    if (
      /ruffle|emulatorjs|jsapi|googletagmanager|google-analytics|cloudflareinsights|cpwebassets\.codepen|jquery/i.test(
        u,
      )
    )
      continue;
    if (/^(data|blob|about|javascript):/i.test(u)) continue;
    set.add(u.split('#')[0]);
  }
  return set;
}

export type ScriptCat =
  | 'ruffle'
  | 'emulator'
  | 'unity'
  | 'codepen-embed'
  | 'tracker'
  | 'google-leftover'
  | 'library'
  | 'game'
  | 'known-extra'
  | 'extra'
  | 'blob'
  | 'unknown';

export const KNOWN_EXTRA: { re: RegExp; name: string; note: string; recommendation: string }[] = [
  {
    re: /\/cloak\.js(\?|$)/i,
    name: 'cloak.js',
    note: 'Tab-cloak + panic-key helper from another games site (a456pur/seraph). Reads a tabCloakPreset cookie and panicKey/panicUrl from localStorage, changes title/favicon, and on panic empties the page and navigates to panicUrl. Inside our game iframe nothing ever sets those values, and an iframe cannot change the tab title/favicon or navigate the tab.',
    recommendation: 'recommended: remove (does nothing useful inside the game iframe)',
  },
  {
    re: /s3\.amazonaws\.com\/.*scr\.js|\/scr\.js(\?|$)/i,
    name: 'scr.js (S3)',
    note: 'Script on an S3 bucket; purpose unknown. The bucket no longer exists (S3 answers NoSuchBucket), so anyone could re-register the bucket name and serve any script on play.fort1nd.com.',
    recommendation: 'recommended: remove (dead URL, bucket-takeover risk)',
  },
];

export function host(u: string) {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function ownerRepo(u: string): string | null {
  const p = pinning(u);
  if (p.owner && p.repo) return `${p.owner}/${p.repo}`.toLowerCase();
  if (p.pkg) return `npm:${p.pkg}`;
  if (p.provider === 'github-pages' && p.owner) return `${p.owner}.github.io`;
  return null;
}

export function scriptCategory(url: string): ScriptCat {
  const u = url.toLowerCase();
  if (u.startsWith('blob:')) return 'blob';
  if (KNOWN_EXTRA.some((k) => k.re.test(url))) return 'known-extra';
  if (TRACKERS.some((t) => t.re.test(url))) return /jsapi/.test(u) ? 'google-leftover' : 'tracker';
  if (EXTRA_PATTERNS.some((x) => x.re.test(url))) return 'extra';
  if (/@ruffle-rs|ruffle-rs\/|\/ruffle(\.min)?\.js(\?|$)/.test(u)) return 'ruffle';
  if (/emulatorjs|\/emu@|\/data\/loader\.js|emulator\.min\.js|browserfs|dosbox|emularity|\/js\/loader\.js/.test(u))
    return 'emulator';
  if (/unityloader|unityprogress|unityconfig|\.loader\.js|\.framework\.js|unityframework|templatedata/.test(u))
    return 'unity';
  if (CODEPEN_ASSETS.test(u)) return 'codepen-embed';
  if (KNOWN_LIBS.test(u)) return 'library';
  return 'game';
}

export const ENGINE_NOTES = {
  ejs: 'EmulatorJS engine storage; shared by every EmulatorJS game on the origin, entries keyed per game/ROM',
  ruffle: 'Ruffle stores Flash SharedObjects in localStorage keyed by the SWF path + object name',
  unityIdbfs:
    'Unity PlayerPrefs/saves; shared DB name for every Unity game on the origin, keyed by a hash of the build URL',
  unityCache: 'Unity asset cache; shared DB, keyed by URL',
};

export function engineUses(kind: string): StorageUse[] {
  if (kind === 'unity')
    return [
      { type: 'indexedDB', name: '/idbfs', where: 'Unity engine (known)', note: ENGINE_NOTES.unityIdbfs },
      { type: 'indexedDB', name: 'UnityCache', where: 'Unity engine (known)', note: ENGINE_NOTES.unityCache },
    ];
  if (kind === 'flash')
    return [
      { type: 'localStorage', name: '<ruffle SharedObjects>', where: 'Ruffle (known)', note: ENGINE_NOTES.ruffle },
    ];
  return [];
}

const TEST_KEYS = /^(test|testingLocalStorage|__test__|_test|storageTest|localStorageTest|ls_test)$/i;

export function isEngineWide(u: StorageUse) {
  return !!u.note && /engine|shared|keyed/i.test(u.note);
}

export function clashKey(u: StorageUse, opts: { serviceWorkers?: boolean } = {}): string | null {
  if (isEngineWide(u)) return null;
  if (u.type === 'service-worker' && !opts.serviceWorkers) return null;
  if (u.name.startsWith('<dynamic')) return null;
  if (/^(getItem|setItem|removeItem|clear|key|length)$/.test(u.name) || u.name === 'EM_FS_') return null;
  if (TEST_KEYS.test(u.name)) return null;
  return `${u.type} ${u.name}`;
}

export function clashNames(uses: StorageUse[]): string[] {
  return [...new Set(uses.map((u) => clashKey(u)).filter((k): k is string => !!k))].sort();
}

function merge(into: StorageUse[], more: StorageUse[]) {
  for (const x of more) if (!into.some((y) => y.type === x.type && y.name === x.name)) into.push(x);
}

export async function scanStorage(html: string): Promise<{ uses: StorageUse[]; scanned: string[]; failed: string[] }> {
  const cl = classify(html);
  const uses = storageUses(html, 'wrapper');
  const scanned: string[] = [];
  const failed: string[] = [];
  let refs = extractRefs(html).filter((r) => r.kind !== 'link');
  if (cl.kind === 'loader') {
    for (const r of refs.filter((x) => x.kind === 'fetch' && x.url && /^https?:/.test(x.url))) {
      const res = await getText(r.url!);
      if (!res.text) {
        failed.push(r.url!);
        continue;
      }
      scanned.push(r.url!);
      merge(uses, storageUses(res.text, r.url!));
      if (/<html|<script|<body/i.test(res.text))
        for (const inner of extractRefs(res.text)) {
          if (inner.kind === 'link') continue;
          const abs = inner.relative ? safeUrl(inner.raw, r.url!) : inner.url;
          if (abs) refs.push({ ...inner, url: abs, relative: false });
        }
    }
  }
  const ejsData = (cl.details as { pathtodata?: string | null }).pathtodata;
  for (const r of refs) {
    if (r.kind !== 'script' || !r.url || !/^https?:/.test(r.url)) continue;
    if (scriptCategory(r.url) !== 'game') continue;
    const res = await getText(r.url, 15 * 1024 * 1024);
    if (!res.text) {
      failed.push(r.url);
      continue;
    }
    scanned.push(r.url);
    merge(uses, storageUses(res.text, r.url));
  }
  if (cl.variant === 'emulated-ejs' && ejsData) {
    for (const f of ['loader.js', 'emulator.min.js', 'src/storage.js', 'src/emulator.js']) {
      const url = ejsData.replace(/\/?$/, '/') + f;
      const res = await getText(url, 15 * 1024 * 1024);
      if (!res.text || !res.status || res.status >= 400) continue;
      merge(
        uses,
        storageUses(res.text, `EmulatorJS ${f} (${ejsData})`).map((u) => ({ ...u, note: ENGINE_NOTES.ejs })),
      );
    }
  }
  merge(uses, engineUses(cl.kind));
  return { uses, scanned, failed };
}

function safeUrl(raw: string, base: string) {
  try {
    return new URL(raw, base).toString();
  } catch {
    return null;
  }
}
