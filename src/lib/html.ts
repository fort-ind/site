const OUTSIDE_LINK = /<a\b(?![^>]*\starget=)([^>]*\shref="(?:https?:\/\/|mailto:)[^>]*)>/g;

export function openOutside(html: string): string {
  return html.replace(OUTSIDE_LINK, '<a$1 target="_blank" rel="noopener">');
}

const VOID_TAG = /^<(?:area|br|col|embed|hr|img|input|link|meta|source|track|wbr)\b|\/>$/;

export function indentHtml(html: string, depth: number): string {
  const lines: string[] = [];
  for (const line of html.split('\n').map((text) => text.trim())) {
    if (!line) continue;
    const tags = line.match(/<\/?[a-z][^>]*>/gi) ?? [];
    const closedFirst = line.match(/^(?:<\/[^>]*>\s*)+/)?.[0].match(/<\//g)?.length ?? 0;
    lines.push('  '.repeat(Math.max(depth - closedFirst, 0)) + line);
    for (const tag of tags) {
      if (tag.startsWith('</')) depth -= 1;
      else if (!VOID_TAG.test(tag)) depth += 1;
    }
  }
  return lines.join('\n').trimStart();
}
