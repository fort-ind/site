export function cleanScrapedHtml(html: string): string {
  return html
    .replace(/font-family:\s*Comfortaa[^;"]*;?\s*/gi, '')
    .replace(/\sstyle="\s*"/g, '');
}

export function withVersion(html: string, version: string): string {
  return html.replace(/Version\s+\d[\w.]*/g, `Version ${version}`);
}
