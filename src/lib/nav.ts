import { getCollection } from 'astro:content';
import navJson from '../data/nav.json';
import { entryPath, type EmulatorEntry, type GameEntry } from './games';

export interface NavItem {
  label: string;
  kind: 'page' | 'section' | 'games' | 'emulators';
  path?: string;
  category?: string;
  children?: NavItem[];
}

export interface NavNode {
  label: string;
  href?: string;
  children: NavNode[];
  active: boolean;
  open: boolean;
}

const HOME = '/homemenu';

export const siteName: string = navJson.siteName;
export const navItems = navJson.items as NavItem[];

function navNode(label: string, href?: string, children: NavNode[] = []): NavNode {
  return { label, href, children, active: false, open: false };
}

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
  return p === '/' ? HOME : p;
}

export function entryTree(entries: (GameEntry | EmulatorEntry)[]): NavNode[] {
  const order = ({ data }: GameEntry | EmulatorEntry) => data.order ?? Number.MAX_SAFE_INTEGER;
  const sorted = [...entries]
    .sort((a, b) => order(a) - order(b) || a.data.title.localeCompare(b.data.title))
    .map((entry) => ({ path: entryPath(entry), node: navNode(entry.data.title, entryPath(entry)) }));
  const roots: NavNode[] = [];
  for (const entry of sorted) {
    const [parent] = sorted
      .filter((other) => other !== entry && entry.path.startsWith(`${other.path}/`))
      .sort((a, b) => b.path.length - a.path.length);
    (parent?.node.children ?? roots).push(entry.node);
  }
  return roots;
}

async function resolve(item: NavItem): Promise<NavNode> {
  if (item.kind === 'games')
    return navNode(
      item.label,
      undefined,
      entryTree(await getCollection('games', ({ data }) => data.category === item.category && !data.hidden)),
    );
  if (item.kind === 'emulators')
    return navNode(item.label, undefined, entryTree(await getCollection('emulators', ({ data }) => !data.hidden)));
  return navNode(item.label, item.path, await Promise.all((item.children ?? []).map(resolve)));
}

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

let base: Promise<NavNode[]> | undefined;

export async function getNav(path: string): Promise<NavNode[]> {
  base ??= Promise.all(navItems.map(resolve));
  return mark(await base, canonicalPath(path));
}
