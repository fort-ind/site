import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { DomUtils, parseDocument } from 'htmlparser2';
import { baseHref, resolveRef } from '../lib/wrapper.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export type Decisions = {
  approvedRemovals: { date: string; urls: string[] };
  fixE: { date: string; scripts: { url: string; name: string; stub: string }[] };
};

export const DECISIONS: Decisions = JSON.parse(readFileSync(path.join(HERE, 'decisions.json'), 'utf8'));

export type ScriptTag = { tag: string; attrs: string; src: string; url: string | null };

const SCRIPT_TAG = /<script\b([^>]*)>([\s\S]*?)<\/script(?=[\s/>])[^>]*>/gi;

function srcOf(attrs: string): string | null {
  const m = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
}

export function scriptTags(html: string): ScriptTag[] {
  const base = baseHref(html);
  const out: ScriptTag[] = [];
  for (const m of html.matchAll(SCRIPT_TAG)) {
    const src = srcOf(m[1]);
    if (src === null || !src.trim()) continue;
    out.push({ tag: m[0], attrs: m[1], src, url: resolveRef(src, base).url });
  }
  return out;
}

export type Change = { transform: string; url?: string; detail: string };

export function removeApprovedScripts(html: string): { html: string; changes: Change[] } {
  const approved = new Set(DECISIONS.approvedRemovals.urls);
  const changes: Change[] = [];
  let out = html;
  for (const t of scriptTags(html)) {
    if (!t.url || !approved.has(t.url)) continue;
    out = out.replace(t.tag, '');
    changes.push({ transform: 'approved-removal', url: t.url, detail: 'removed <script> tag' });
  }
  return { html: out, changes };
}

function stubTag(attrs: string, stub: string) {
  const kept = attrs
    .replace(/\s*\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '')
    .replace(/\s*\b(async|defer)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '');
  return `<script${kept}>${stub.trim()}</script>`;
}

export const BLOCKED_JSDELIVR_USERS = ['AndreajnRcm4', 'fr6ks8ab', 'genizy', 'gn-math', 'te-se-kl'];

export type GhRef = { user: string; repo: string; ref: string; prefix: string };

const GH_REF =
  /(?:https?:)?\/\/cdn\.jsdelivr\.net\/gh\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:@([A-Za-z0-9_.\-]+))?(?=\/|["'\s)\\]|$)/g;

export function blockedGhRefs(text: string): GhRef[] {
  const seen = new Map<string, GhRef>();
  for (const m of text.matchAll(GH_REF)) {
    if (!BLOCKED_JSDELIVR_USERS.some((u) => u.toLowerCase() === m[1].toLowerCase())) continue;
    const ref = { user: m[1], repo: m[2], ref: m[3] ?? '', prefix: m[0] };
    seen.set(`${ref.user}/${ref.repo}@${ref.ref}`, ref);
  }
  return [...seen.values()];
}

export function mirrorBase(playUrl: string, user: string, repo: string, commit: string) {
  return `${playUrl}/_mirror/gh/${user}/${repo}@${commit}`;
}

export function rewriteForMirror(
  text: string,
  playUrl: string,
  pins: Record<string, string>,
): { text: string; rewrites: number } {
  let rewrites = 0;
  const out = text.replace(GH_REF, (whole, user: string, repo: string, ref: string | undefined) => {
    const commit = pins[`${user}/${repo}@${ref ?? ''}`];
    if (!commit) return whole;
    rewrites++;
    return mirrorBase(playUrl, user, repo, commit);
  });
  return { text: out, rewrites };
}

export type SnapshotRule = { from: string; to: string };

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function snapshotRuleRe(rule: SnapshotRule) {
  const rest = rule.from.replace(/^https?:\/\//, '');
  return new RegExp(`(?:https?:)?//${escapeRe(rest)}(?=[/"'\\s)\\\\]|$)`, 'g');
}

function rewriteByRules(text: string, rules: SnapshotRule[], target: (rule: SnapshotRule) => string) {
  let rewrites = 0;
  let out = text;
  for (const rule of rules) {
    out = out.replace(snapshotRuleRe(rule), () => {
      rewrites++;
      return target(rule);
    });
  }
  return { text: out, rewrites };
}

export function rewriteSnapshots(text: string, playUrl: string, rules: SnapshotRule[]) {
  return rewriteByRules(text, rules, (rule) => `${playUrl}/${rule.to}`);
}

export function applyFixC(text: string, rules: SnapshotRule[]) {
  return rewriteByRules(text, rules, (rule) => rule.to);
}

export function applyFixE(html: string, only?: string[]): { html: string; changes: Change[] } {
  const changes: Change[] = [];
  let out = html;
  for (const t of scriptTags(html)) {
    const rule = DECISIONS.fixE.scripts.find((s) => s.url === t.url);
    if (!rule || (only && !only.includes(rule.url))) continue;
    const stub = readFileSync(path.join(HERE, rule.stub), 'utf8');
    out = out.replace(t.tag, () => stubTag(t.attrs, stub));
    changes.push({ transform: 'fix-e', url: rule.url, detail: `replaced with inline no-op stub ${rule.stub}` });
  }
  return { html: out, changes };
}

type Edit = { start: number; end: number; text: string; changes: Change[] };

function applyEdits(html: string, edits: Edit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Edit[] = [];
  for (const e of sorted) {
    const last = kept[kept.length - 1];
    if (last && e.start < last.end) continue;
    kept.push(e);
  }
  let out = html;
  for (const e of kept.reverse()) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

function keptChanges(edits: Edit[]): Change[] {
  const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Change[] = [];
  let end = -1;
  for (const e of sorted) {
    if (e.start < end) continue;
    kept.push(...e.changes);
    end = e.end;
  }
  return kept;
}

const GADGET_TAGS: { re: RegExp; detail: string }[] = [
  { re: /<Content\b[^>]*>\s*<!\[CDATA\[/gi, detail: 'removed <Content><![CDATA[' },
  { re: /\]\]>\s*<\/Content\s*>/gi, detail: 'removed ]]></Content>' },
  { re: /<\/Content\s*>/gi, detail: 'removed </Content>' },
  { re: /<Content\b[^>]*>/gi, detail: 'removed <Content>' },
  { re: /<ModulePrefs\b[^>]*?\/?>/gi, detail: 'removed <ModulePrefs>' },
  { re: /<\/ModulePrefs\s*>/gi, detail: 'removed </ModulePrefs>' },
  { re: /<Module\b[^>]*>/gi, detail: 'removed <Module>' },
  { re: /<\/Module\s*>/gi, detail: 'removed </Module>' },
];

function gadgetWrapperEdits(html: string): Edit[] {
  const edits: Edit[] = [];
  for (const { re, detail } of GADGET_TAGS) {
    for (const m of html.matchAll(re)) {
      let end = m.index! + m[0].length;
      if (html[end] === '\r' && html[end + 1] === '\n') end += 2;
      else if (html[end] === '\n') end += 1;
      edits.push({ start: m.index!, end, text: '', changes: [{ transform: 'gadget-wrapper', detail }] });
    }
  }
  return edits;
}

function isJsScript(attrs: string) {
  if (/\bsrc\s*=/i.test(attrs)) return false;
  const type = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1]?.toLowerCase();
  return !type || /^(text|application)\/(java|ecma)script$|^module$/.test(type);
}

function parses(code: string) {
  try {
    new vm.Script(code);
    return true;
  } catch {
    return false;
  }
}

type CallRule = { re: RegExp; transform: string; label: string; when: (html: string) => boolean };

const CALL_RULES: CallRule[] = [
  {
    re: /(?:window\.)?gadgets\.util\.\w+\((?:[^()]|\([^()]*\))*\)/g,
    transform: 'gadget-calls',
    label: 'gadgets.util call',
    when: (html) => !/\bgadgets\s*\.\s*util\s*=|\bgadgets\s*=\s*[{(]|var\s+gadgets\s*=/.test(html),
  },
  {
    re: /(?:window\.)?google\.csi\.\w+\((?:[^()]|\([^()]*\))*\)/g,
    transform: 'gadget-calls',
    label: 'google.csi call',
    when: (html) => !/\bgoogle\s*\.\s*csi\s*=/.test(html),
  },
  {
    re: /(?:window\.)?(?:parent|top)\.maeExportApis_\(\s*\)/g,
    transform: 'google-sites-leftovers',
    label: 'window.parent.maeExportApis_() call',
    when: () => true,
  },
];

function stripCalls(code: string, rules: CallRule[]): { code: string; removed: Change[]; skipped: Change[] } {
  let out = code;
  const removed: Change[] = [];
  const skipped: Change[] = [];
  for (const rule of rules) {
    const re = new RegExp(`${rule.re.source}(?:[ \\t]*;)?`, 'g');
    out = out.replace(re, (call: string, offset: number, whole: string) => {
      const before = whole.slice(0, offset).replace(/[ \t]+$/, '');
      const after = whole.slice(offset + call.length);
      const statementStart = before === '' || /[;{}\n]$/.test(before);
      const statementEnd = call.endsWith(';') || /^\s*(\n|$|})/.test(after);
      if (!statementStart || !statementEnd) {
        skipped.push({
          transform: rule.transform,
          detail: `left ${rule.label} used inside an expression: ${call.slice(0, 80)}`,
        });
        return call;
      }
      removed.push({ transform: rule.transform, detail: `removed ${rule.label}: ${call.slice(0, 80)}` });
      return '';
    });
  }
  return { code: out, removed, skipped };
}

function inlineCallEdits(html: string): { edits: Edit[]; notes: Change[] } {
  const rules = CALL_RULES.filter((r) => r.when(html));
  const edits: Edit[] = [];
  const notes: Change[] = [];
  for (const m of html.matchAll(SCRIPT_TAG)) {
    if (!isJsScript(m[1])) continue;
    const code = m[2];
    if (!rules.some((r) => new RegExp(r.re.source).test(code))) continue;
    const res = stripCalls(code, rules);
    notes.push(...res.skipped);
    if (!res.removed.length) continue;
    if (parses(code) && !parses(res.code)) {
      notes.push({
        transform: res.removed[0].transform,
        detail: `kept the call(s) in one script: removing them would break its syntax (${res.removed.map((r) => r.detail).join('; ')})`,
      });
      continue;
    }
    const start = m.index! + m[0].indexOf('>') + 1;
    edits.push({ start, end: start + code.length, text: res.code, changes: res.removed });
  }
  return { edits, notes };
}

const AD_ORIGIN =
  /(^|\.)(imasdk\.googleapis\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|googletagservices\.com|googletagmanager\.com)(:\d+)?$/i;

function originTrialHost(token: string): string | null {
  try {
    const text = Buffer.from(token, 'base64').toString('latin1');
    const json = text.slice(text.indexOf('{'));
    const origin = JSON.parse(json.slice(0, json.lastIndexOf('}') + 1)).origin as string;
    return new URL(origin).host;
  } catch {
    const m = Buffer.from(token, 'base64')
      .toString('latin1')
      .match(/"origin"\s*:\s*"https?:\/\/([^"/]+)/);
    return m ? m[1] : null;
  }
}

const VOID = new Set([
  'meta',
  'link',
  'img',
  'br',
  'hr',
  'input',
  'source',
  'embed',
  'param',
  'base',
  'col',
  'area',
  'track',
  'wbr',
]);

function elementRange(html: string, el: any): { start: number; end: number } | null {
  const start = el.startIndex as number | null;
  const endIdx = el.endIndex as number | null;
  if (start == null || endIdx == null) return null;
  const text = html.slice(start, endIdx + 1);
  const name = String(el.name).toLowerCase();
  if (!new RegExp(`^<${name}\\b`, 'i').test(text)) return null;
  if (!VOID.has(name) && !new RegExp(`</${name}\\s*>$`, 'i').test(text)) return null;
  return { start, end: endIdx + 1 };
}

function adLeftoverEdits(html: string): { edits: Edit[]; notes: Change[] } {
  const doc = parseDocument(html, { withStartIndices: true, withEndIndices: true, lowerCaseTags: true });
  const edits: Edit[] = [];
  const notes: Change[] = [];
  const pick = (el: any, detail: string) => {
    const r = elementRange(html, el);
    if (!r) {
      notes.push({ transform: 'ad-leftovers', detail: `left ${detail}: could not find its exact markup` });
      return;
    }
    edits.push({ ...r, text: '', changes: [{ transform: 'ad-leftovers', detail: `removed ${detail}` }] });
  };
  const all = DomUtils.findAll(() => true, doc.children) as any[];
  for (const el of all) {
    const id = el.attribs?.id ?? '';
    const cls = el.attribs?.class ?? '';
    const name = String(el.name).toLowerCase();
    if (id === 'sdk__advertisement' || id === 'sdk__advertisement_slot') pick(el, `#${id} ad block`);
    else if ((id === 'imaContainer' || id === 'imaContainer_new') && name === 'div')
      pick(el, `#${id} IMA ad container`);
    else if (/(^|\s)ima-ad-container(\s|$)/.test(cls)) pick(el, 'IMA ad container');
    else if (name === 'iframe' && /^\s*(https?:)?\/\/imasdk\.googleapis\.com\//i.test(el.attribs?.src ?? ''))
      pick(el, 'IMA ad iframe');
    else if (name === 'meta' && /^origin-trial$/i.test(el.attribs?.['http-equiv'] ?? '')) {
      const host = originTrialHost(el.attribs?.content ?? '');
      if (host && AD_ORIGIN.test(host)) pick(el, `origin-trial <meta> for ${host}`);
    }
  }
  return { edits, notes };
}

function scriptTagEdits(html: string): Edit[] {
  const base = baseHref(html);
  const edits: Edit[] = [];
  for (const m of html.matchAll(SCRIPT_TAG)) {
    const src = srcOf(m[1]);
    if (src === null) continue;
    const range = { start: m.index!, end: m.index! + m[0].length };
    const url = src.trim() ? resolveRef(src, base).url : null;
    const remove = (change: Change) => edits.push({ ...range, text: '', changes: [change] });
    if (!src.trim()) remove({ transform: 'empty-script', detail: 'removed <script src="">' });
    else if (/^blob:/i.test(src.trim()))
      remove({ transform: 'blob-script', url: src.trim(), detail: 'removed <script src="blob:…">' });
    else if (url && /^https?:\/\/www\.google\.com\/jsapi(\?|$)/i.test(url))
      remove({ transform: 'google-sites-leftovers', url, detail: 'removed the Google jsapi <script>' });
    else if (url && /^https?:\/\/imasdk\.googleapis\.com\//i.test(url))
      remove({ transform: 'ad-leftovers', url, detail: 'removed the IMA ad SDK <script>' });
  }
  return edits;
}

export function applyFixedTransforms(html: string): { html: string; changes: Change[]; notes: Change[] } {
  const calls = inlineCallEdits(html);
  const ads = adLeftoverEdits(html);
  const edits = [...gadgetWrapperEdits(html), ...calls.edits, ...ads.edits, ...scriptTagEdits(html)];
  return { html: applyEdits(html, edits), changes: keptChanges(edits), notes: [...calls.notes, ...ads.notes] };
}

export const FIX_F_PINS = path.join(HERE, 'fix-f-pins.json');

const readJson = (file: string) => JSON.parse(readFileSync(path.resolve(HERE, file), 'utf8'));

export type FixFRepo = {
  jsdelivr: string;
  user: string;
  repo: string;
  ref: string | null;
  repoExists: boolean;
  commit: string | null;
  files: string[];
  bytes: number;
};

export function fixFPins(extra: Record<string, string> = {}): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const r of readJson(FIX_F_PINS).repos as FixFRepo[])
    if (r.commit) pins[`${r.user}/${r.repo}@${r.ref ?? ''}`] = r.commit;
  return { ...pins, ...extra };
}

export function snapshotRules(): SnapshotRule[] {
  return (readJson('mirror-snapshots.json').snapshots as SnapshotRule[]).map(({ from, to }) => ({ from, to }));
}

export function fixCRules(): { from: string; to: string }[] {
  return (readJson('fix-c-pins.json').rules as { from: string; to: string }[]).map(({ from, to }) => ({ from, to }));
}

export type NormalizeOptions = {
  playUrl: string;
  kind: string;
  raw?: boolean;
  keepScripts?: string[];
  extraPins?: Record<string, string>;
};

export type Normalized = { html: string; changes: Change[]; notes: Change[] };

export type GameFixes = {
  replace: { from: string; to: string }[];
  mirror: { repo: string; commit: string; files: string[] }[];
};

export const gameFixes = (): GameFixes => readJson('game-fixes.json');

function applyGameFixes(text: string, playUrl: string) {
  let rewrites = 0;
  let out = text;
  for (const { from, to } of gameFixes().replace) {
    const parts = out.split(from);
    rewrites += parts.length - 1;
    out = parts.join(to.replace('{play}', playUrl));
  }
  return { text: out, rewrites };
}

export function rewriteMirrors(text: string, playUrl: string, extraPins: Record<string, string> = {}) {
  const g = applyGameFixes(text, playUrl);
  const f = rewriteForMirror(g.text, playUrl, fixFPins(extraPins));
  const s = rewriteSnapshots(f.text, playUrl, snapshotRules());
  return { text: s.text, gameFixes: g.rewrites, fixF: f.rewrites, snapshots: s.rewrites };
}

export function normalizeWrapper(original: string, opts: NormalizeOptions): Normalized {
  if (opts.raw) return { html: original, changes: [], notes: [{ transform: 'raw', detail: 'uploaded exactly as-is' }] };
  const fixed = applyFixedTransforms(original);
  const removed = removeApprovedScripts(fixed.html);
  const changes: Change[] = [...fixed.changes, ...removed.changes];
  if (opts.kind === 'unknown') return { html: removed.html, changes, notes: fixed.notes };
  const stubbable = DECISIONS.fixE.scripts.map((s) => s.url).filter((u) => !(opts.keepScripts ?? []).includes(u));
  const stubbed = applyFixE(removed.html, stubbable);
  changes.push(...stubbed.changes);
  const mirrored = rewriteMirrors(stubbed.html, opts.playUrl, opts.extraPins);
  if (mirrored.gameFixes)
    changes.push({ transform: 'game-fix', detail: `${mirrored.gameFixes} address(es) replaced from game-fixes.json` });
  if (mirrored.fixF)
    changes.push({
      transform: 'fix-f',
      detail: `${mirrored.fixF} jsDelivr URL(s) from blocked users now load from the R2 mirror`,
    });
  if (mirrored.snapshots)
    changes.push({
      transform: 'fix-f-snapshot',
      detail: `${mirrored.snapshots} URL(s) now load from the dated snapshot mirror`,
    });
  const pinned = applyFixC(mirrored.text, fixCRules());
  if (pinned.rewrites)
    changes.push({ transform: 'fix-c', detail: `${pinned.rewrites} floating CDN ref(s) pinned to a commit` });
  return { html: pinned.text, changes, notes: fixed.notes };
}
