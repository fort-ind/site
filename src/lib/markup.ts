import { markdownToHtml } from 'satteri';
import textColors from '../data/text-colors.json';

export const NEW_GAMES_MARKER = '<!--new-games-->';

export interface Line {
  text: string;
  number: number;
  file: string;
}

export interface TitledBlock {
  title: string;
  line: Line;
  lines: Line[];
}

export interface Tag {
  name: string;
  attrs: string;
  closing: boolean;
  start: number;
  end: number;
  line: Line;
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
const TITLE = /^(?:#\s+(.+?)|<h1[^>]*>(.+?)<\/h1>)\s*$/i;
const WHOLE_LINE = /^<(h[2-6]|p|li|div|center|blockquote|td|th|summary)(\s[^>]*)?>(.*)<\/\1>$/i;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const FENCE = /^\s*```/;
const CSS_COLOR = /^#?[\w(),.%\s-]+$/;

export function fail(line: Line, message: string): never {
  throw new Error(`${line.file}, line ${line.number}: ${message}`);
}

function render(markdown: string): string {
  const { html } = markdownToHtml(markdown, { features: { gfm: { footnotes: false }, frontmatter: false } });
  const plain = markdown.includes('mailto:') ? html : html.replace(/<a href="mailto:[^"]*">([^<]*)<\/a>/g, '$1');
  return plain.trim();
}

export function inline(markdown: string): string {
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
  return lines.flatMap((line) => {
    const { text } = line;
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
      line,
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

export function toHtml(lines: Line[]): { html: string; newGames?: Tag } {
  const { text, newGames } = expandTags(lines);
  const html = render(toMarkdown(text))
    .replace(/<(\/?)i(?=[\s>])/g, '<$1em')
    .replace(/<a href="(https?:\/\/[^"]*)">/g, '<a href="$1" target="_blank" rel="noopener">');
  return { html, newGames };
}

export function readLines(source: string, file: string): Line[] {
  const text = source.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ''));
  return text.split('\n').map((raw, i) => ({ text: raw, number: i + 1, file }));
}

export function splitByTitle(lines: Line[]): { before: Line[]; blocks: TitledBlock[] } {
  const before: Line[] = [];
  const blocks: TitledBlock[] = [];
  for (const line of lines) {
    const title = line.text.trim().match(TITLE);
    if (title) blocks.push({ title: title[1] ?? title[2], line, lines: [] });
    else (blocks.at(-1)?.lines ?? before).push(line);
  }
  return { before, blocks };
}
