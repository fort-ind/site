import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseHref, resolveRef } from '../lib/wrapper.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export type Decisions = {
  approvedRemovals: { date: string; urls: string[] };
  fixE: { date: string; scripts: { url: string; name: string; stub: string }[] };
};

export const DECISIONS: Decisions = JSON.parse(readFileSync(path.join(HERE, 'decisions.json'), 'utf8'));

export type ScriptTag = { tag: string; attrs: string; src: string; url: string | null };

const SCRIPT_TAG = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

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

export type Change = { transform: string; url: string; detail: string };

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

export function rewriteSnapshots(
  text: string,
  playUrl: string,
  rules: SnapshotRule[],
): { text: string; rewrites: number } {
  let rewrites = 0;
  let out = text;
  for (const rule of rules) {
    out = out.replace(snapshotRuleRe(rule), () => {
      rewrites++;
      return `${playUrl}/${rule.to}`;
    });
  }
  return { text: out, rewrites };
}

export function applyFixC(text: string, rules: { from: string; to: string }[]): { text: string; rewrites: number } {
  let rewrites = 0;
  let out = text;
  for (const rule of rules) {
    out = out.replace(snapshotRuleRe({ from: rule.from, to: rule.to }), () => {
      rewrites++;
      return rule.to;
    });
  }
  return { text: out, rewrites };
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
