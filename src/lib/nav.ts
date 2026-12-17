import { getCollection } from 'astro:content';
import { emulatorPath, gamePath } from './games';
import navJson from '../data/nav.json';
import pagesJson from '../data/pages.json';

interface RawItem {
  label: string;
  kind: 'page' | 'section' | 'games' | 'emulators';
  path?: string;
  category?: string;
  children?: RawItem[];
}

export interface Entry {
  label: string;
  path: string;
  order: number;
}

export interface NavNode {
  label: string;
  href?: string;
  children: NavNode[];
  active: boolean;
  open: boolean;
}

interface PageRecord {
  path: string;
  hidden?: boolean;
  sameAs?: string;
}

const pageRecords = (pagesJson as { pages: PageRecord[] }).pages;
const sameAs = new Map(pageRecords.filter((p) => p.sameAs).map((p) => [p.path, p.sameAs as string]));
const hiddenPages = new Set(pageRecords.filter((p) => p.hidden).map((p) => p.path));

export const siteName: string = (navJson as { siteName: string }).siteName;

export function normalizePath(raw: string): string {
  let p = raw;
  try {
    p = decodeURI(p);
  } catch {}
  p = p.replace(/\.html$/, '').replace(/\/index$/, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

export function canonicalPath(raw: string): string {
  const p = normalizePath(raw);
  return sameAs.get(p) ?? p;
}

export function nest(entries: Entry[]): NavNode[] {
  const sorted = [...entries].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  const nodes = new Map(
    sorted.map((e) => [e.path, { label: e.label, href: e.path, children: [], active: false, open: false } as NavNode]),
  );
  const roots: NavNode[] = [];
  for (const e of sorted) {
    const parent = sorted
      .filter((o) => o !== e && e.path.startsWith(`${o.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    (parent ? nodes.get(parent.path)!.children : roots).push(nodes.get(e.path)!);
  }
  return roots;
}

async function resolve(items: RawItem[]): Promise<NavNode[]> {
  const out: NavNode[] = [];
  for (const item of items) {
    if (item.kind === 'games') {
      const games = await getCollection('games', ({ data }) => data.category === item.category && !data.hidden);
      out.push({
        label: item.label,
        children: nest(
          games.map((g) => ({
            label: g.data.title,
            path: gamePath(g),
            order: g.data.order ?? Number.MAX_SAFE_INTEGER,
          })),
        ),
        active: false,
        open: false,
      });
    } else if (item.kind === 'emulators') {
      const emulators = await getCollection('emulators', ({ data }) => !data.hidden);
      out.push({
        label: item.label,
        children: nest(
          emulators.map((e) => ({
            label: e.data.title,
            path: emulatorPath(e),
            order: e.data.order ?? Number.MAX_SAFE_INTEGER,
          })),
        ),
        active: false,
        open: false,
      });
    } else if (item.kind === 'page') {
      if (!item.path || hiddenPages.has(item.path)) continue;
      out.push({
        label: item.label,
        href: item.path,
        children: await resolve(item.children ?? []),
        active: false,
        open: false,
      });
    } else {
      out.push({ label: item.label, children: await resolve(item.children ?? []), active: false, open: false });
    }
  }
  return out;
}

let base: Promise<NavNode[]> | undefined;

function mark(nodes: NavNode[], current: string): NavNode[] {
  return nodes.map((n) => {
    const children = mark(n.children, current);
    const active = !!n.href && canonicalPath(n.href) === current;
    const open = children.some((c) => c.active || c.open) || (active && children.length > 0);
    return { ...n, children, active, open };
  });
}

export function pageLabel(nodes: NavNode[]): string | undefined {
  const node = nodes.find((n) => n.active || n.open);
  return node?.active ? node.label : node && pageLabel(node.children);
}

export function sectionLabel(nodes: NavNode[]): string | undefined {
  const node = nodes.find((n) => n.open);
  if (!node) return undefined;
  return sectionLabel(node.children) ?? (node.href ? undefined : node.label);
}

export async function getNav(path: string): Promise<NavNode[]> {
  base ??= resolve((navJson as { items: RawItem[] }).items);
  return mark(await base, canonicalPath(path));
}
