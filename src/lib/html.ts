export function withVersion(html: string, version: string): string {
  return html.replace(/Version\s+\d[\w.]*/g, `Version ${version}`);
}
