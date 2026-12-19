import { markdownToHtml } from 'satteri';
import textColors from '../data/text-colors.json';

export const CHANGELOG_FILE = 'src/content/whatsnew.md';
export const NEW_GAMES_MARKER = '<!--new-games-->';

export interface Release {
  name: string;
  html: string;
  newGamesSince?: string;
}

export interface Changelog {
  note: string;
  releases: Release[];
}

interface Line {
  text: string;
  number: number;
}

interface Tag {
  name: string;
  attrs: string;
  closing: boolean;
  start: number;
  end: number;
  line: number;
}

const COLOR_NAMES = Object.keys(textColors);
const SIZE_TAGS: Record<string, string> = { big: 'larger', small: 'smaller' };
const FONT_SIZES = ['x-small', 'small', 'medium', 'large', 'x-large', 'xx-large', 'xxx-large'];
const VOID_TAGS = ['br', 'hr', 'img', 'wbr', 'new-games'];
const LOOSE_TAGS = ['p', 'li', 'td', 'th', 'tr', 'tbody', 'thead'];
const HTML_TAGS = (
  'a abbr b blockquote center code dd del details div dl dt em font h1 h2 h3 h4 h5 h6 i ins kbd mark ol pre q s ' +
  'samp span strong sub summary sup table tt u ul'
).split(' ');
const KNOWN_TAGS = new Set([
  ...HTML_TAGS,
  ...LOOSE_TAGS,
  ...VOID_TAGS,
  ...COLOR_NAMES,
  ...Object.keys(SIZE_TAGS),
  'color',
]);

const TAG = /<(\/?)([a-z][a-z0-9-]*)((?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?)\/?>/gi;
const RELEASE = /^(?:#\s+(.+?)|<h1[^>]*>(.+?)<\/h1>)\s*$/i;
const WHOLE_LINE = /^<(h[2-6]|p|li|div|center|blockquote|td|th|summary)(\s[^>]*)?>(.*)<\/\1>$/i;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const FENCE = /^\s*```/;
const CSS_COLOR = /^#?[\w(),.%\s-]+$/;

function fail(line: number, message: string): never {
  throw new Error(`${CHANGELOG_FILE}, line ${line}: ${message}`);
}

function render(markdown: string): string {
  const { html } = markdownToHtml(markdown, { features: { gfm: { footnotes: false }, frontmatter: false } });
  const plain = markdown.includes('mailto:') ? html : html.replace(/<a href="mailto:[^"]*">([^<]*)<\/a>/g, '$1');
  return plain.trim();
}

function inline(markdown: string): string {
  return render(markdown).replace(/^<p>([\s\S]*)<\/p>$/, '$1');
}

function isShort(name: string): boolean {
  return name === 'color' || name === 'font' || name in SIZE_TAGS || COLOR_NAMES.includes(name);
}

function attribute(tag: Tag, name: string): string | undefined {
  const m = tag.attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'));
  return (m?.[1] ?? m?.[2] ?? m?.[3])?.trim();
}

function safeColor(value: string | undefined): string | undefined {
  if (!value || !CSS_COLOR.test(value)) return undefined;
  return COLOR_NAMES.includes(value.toLowerCase()) ? `var(--text-${value.toLowerCase()})` : value;
}

function tagStyle(tag: Tag): { color?: string; rest: string[] } {
  if (tag.name in SIZE_TAGS) return { rest: [`font-size: ${SIZE_TAGS[tag.name]}`] };
  if (tag.name === 'font') {
    const face = attribute(tag, 'face')?.replace(/[^\w\s,-]/g, '');
    const size = FONT_SIZES[Number(attribute(tag, 'size')) - 1];
    const rest = [...(face ? [`font-family: ${face}`] : []), ...(size ? [`font-size: ${size}`] : [])];
    return { color: safeColor(attribute(tag, 'color')), rest };
  }
  const color = safeColor(tag.name === 'color' ? attribute(tag, 'is') : tag.name);
  return { color: color ?? fail(tag.line, 'write the color like this: <color is="#ff8800">text</color>'), rest: [] };
}

function openShort(tag: Tag, block: boolean): string {
  const { color, rest } = tagStyle(tag);
  if (!block) return `<span style="${[...(color ? [`color: ${color}`] : []), ...rest].join('; ')}">`;
  const vars = color ? ['title', 'heading', 'subheading', 'normal', 'small'].map((k) => `--sec-${k}: ${color}`) : [];
  return `<div class="gs-text-part" style="${[...vars, ...rest].join('; ')}">`;
}

function tagsIn(lines: Line[]): Tag[] {
  let offset = 0;
  let fenced = false;
  return lines.flatMap(({ text, number }) => {
    const at = offset;
    offset += text.length + 1;
    const fence = FENCE.test(text);
    if (fence) fenced = !fenced;
    if (fence || fenced) return [];
    const visible = text.replace(/`[^`]*`/g, (code) => ' '.repeat(code.length));
    return [...visible.matchAll(TAG)].map((m) => ({
      name: m[2].toLowerCase(),
      attrs: m[3] ?? '',
      closing: m[1] === '/',
      start: at + m.index,
      end: at + m.index + m[0].length,
      line: number,
    }));
  });
}

function expandTags(lines: Line[]): { text: string; newGames?: Tag } {
  const source = lines.map((l) => l.text).join('\n');
  const edits: { start: number; end: number; text: string }[] = [];
  const open: Tag[] = [];
  let newGames: Tag | undefined;
  for (const tag of tagsIn(lines)) {
    if (!KNOWN_TAGS.has(tag.name))
      fail(tag.line, `there is no <${tag.name}> tag. Colors are ${COLOR_NAMES.map((c) => `<${c}>`).join(' ')}`);
    if (tag.name === 'new-games') {
      if (!tag.closing) newGames = tag;
      edits.push({ start: tag.start, end: tag.end, text: tag.closing ? '' : `\n${NEW_GAMES_MARKER}\n` });
      continue;
    }
    if (VOID_TAGS.includes(tag.name) || LOOSE_TAGS.includes(tag.name)) continue;
    if (!tag.closing) {
      open.push(tag);
      continue;
    }
    const last = open.pop();
    if (!last) fail(tag.line, `</${tag.name}> closes a tag that was never opened`);
    if (last.name !== tag.name) fail(last.line, `<${last.name}> is not closed. Add </${last.name}> after its text`);
    if (!isShort(tag.name)) continue;
    const block = last.line !== tag.line;
    const wrap = (html: string) => (block ? `\n${html}\n` : html);
    edits.push({ start: last.start, end: last.end, text: wrap(openShort(last, block)) });
    edits.push({ start: tag.start, end: tag.end, text: wrap(block ? '</div>' : '</span>') });
  }
  if (open.length) fail(open[0].line, `<${open[0].name}> is not closed. Add </${open[0].name}> after its text`);
  let text = source;
  for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
  return { text, newGames };
}

function toMarkdown(text: string): string {
  let out = '';
  let previous = '';
  let fenced = false;
  for (const raw of text.split('\n')) {
    const fence = FENCE.test(raw);
    if (!fenced && !raw.trim()) continue;
    let line = fenced || LIST_ITEM.test(raw) ? raw.trimEnd() : raw.trim();
    if (!fenced) {
      const whole = line.match(WHOLE_LINE);
      if (whole) line = `<${whole[1]}${whole[2] ?? ''}>${inline(whole[3])}</${whole[1]}>`;
      else line = line.replace(/^>(?![\s>])/, '\\>');
    }
    const together =
      fenced ||
      (LIST_ITEM.test(line) && LIST_ITEM.test(previous)) ||
      (line.startsWith('|') && previous.startsWith('|'));
    out += (out ? (together ? '\n' : '\n\n') : '') + line;
    if (fence) fenced = !fenced;
    previous = line;
  }
  return out;
}

function toHtml(lines: Line[]): { html: string; newGames?: Tag } {
  const { text, newGames } = expandTags(lines);
  const html = render(toMarkdown(text))
    .replace(/<(\/?)i(?=[\s>])/g, '<$1em')
    .replace(/<(h[2-6])>/g, '<$1 style="text-align: center">')
    .replace(/<a href="(https?:\/\/[^"]*)">/g, '<a href="$1" target="_blank" rel="noopener">');
  return { html, newGames };
}

function sinceOf(tag: Tag | undefined): string | undefined {
  if (!tag?.attrs.trim()) return undefined;
  const since = tag.attrs.match(/\bsince\s*=\s*["']?(\d{4}-\d{2}-\d{2})["']?\s*\/?$/)?.[1];
  return since ?? fail(tag.line, 'write the date like this: <new-games since="2027-01-31">');
}

export function parseChangelog(source: string): Changelog {
  const text = source.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ''));
  const note: Line[] = [];
  const blocks: { name: string; line: number; lines: Line[] }[] = [];
  text.split('\n').forEach((raw, i) => {
    const title = raw.trim().match(RELEASE);
    const line = { text: raw, number: i + 1 };
    if (title) blocks.push({ name: title[1] ?? title[2], line: i + 1, lines: [] });
    else (blocks.at(-1)?.lines ?? note).push(line);
  });
  if (!blocks.length) fail(1, 'no release found. A release starts with a line like "# 2027.1"');
  let newer: { since?: string; line: number } | undefined;
  const releases = blocks.map(({ name, line, lines }): Release => {
    const { html, newGames } = toHtml(lines);
    const since = sinceOf(newGames);
    if (newGames) {
      if (newer && !newer.since)
        fail(
          newer.line,
          `two releases use <new-games>, so the newer one needs a start date: <new-games since="2027-01-31">`,
        );
      newer = { since, line: newGames.line };
    }
    const label = name.replace(/^version\s+/i, '').replace(/\s+release notes$/i, '');
    if (!label) fail(line, 'the release has no name');
    return { name: inline(label), html, newGamesSince: since };
  });
  return { note: toHtml(note).html, releases };
}
