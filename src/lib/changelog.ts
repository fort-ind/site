import { fail, inline, readLines, splitByTitle, toHtml, type Line, type Tag } from './markup';

export { NEW_GAMES_MARKER } from './markup';
export const CHANGELOG_FILE = 'src/content/whatsnew.md';

export interface Release {
  name: string;
  html: string;
  newGamesSince?: string;
}

export interface Changelog {
  note: string;
  releases: Release[];
}

function sinceOf(tag: Tag | undefined): string | undefined {
  if (!tag?.attrs.trim()) return undefined;
  const since = tag.attrs.match(/\bsince\s*=\s*["']?(\d{4}-\d{2}-\d{2})["']?\s*\/?$/)?.[1];
  return since ?? fail(tag.line, 'write the date like this: <new-games since="2027-01-31">');
}

function centered(lines: Line[]): { html: string; newGames?: Tag } {
  const { html, newGames } = toHtml(lines);
  return { html: html.replace(/<(h[2-6])>/g, '<$1 style="text-align: center">'), newGames };
}

export function parseChangelog(source: string): Changelog {
  const lines = readLines(source, CHANGELOG_FILE);
  const { before, blocks } = splitByTitle(lines);
  if (!blocks.length) fail(lines[0], 'no release found. A release starts with a line like "# 2027.1"');
  let newer: { since?: string; line: Line } | undefined;
  const releases = blocks.map(({ title, line, lines }): Release => {
    const { html, newGames } = centered(lines);
    const since = sinceOf(newGames);
    if (newGames) {
      if (newer && !newer.since)
        fail(
          newer.line,
          `two releases use <new-games>, so the newer one needs a start date: <new-games since="2027-01-31">`,
        );
      newer = { since, line: newGames.line };
    }
    const label = title.replace(/^version\s+/i, '').replace(/\s+release notes$/i, '');
    if (!label) fail(line, 'the release has no name');
    return { name: inline(label), html, newGamesSince: since };
  });
  return { note: centered(before).html, releases };
}
