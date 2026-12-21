import { fail, readLines, splitByTitle, toHtml, type Line } from './markup';

export const NEWS_FILE = 'src/content/news.md';

function newsHtml(lines: Line[]): string {
  const { html, newGames } = toHtml(lines);
  if (newGames) fail(newGames.line, '<new-games> only works in the change log (src/content/whatsnew.md)');
  return html.replace(/<(h[1-6]|p)>/g, '<$1 style="text-align: left">');
}

export function parseNews(source: string): string[] {
  const { before, blocks } = splitByTitle(readLines(source, NEWS_FILE));
  const posts = blocks.flatMap(({ title, line, lines }) => [
    newsHtml([{ ...line, text: `### ${title}` }]),
    newsHtml(lines),
  ]);
  return [newsHtml(before), ...posts].filter(Boolean);
}
