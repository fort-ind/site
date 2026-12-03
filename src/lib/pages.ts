import pagesJson from '../data/pages.json';
import { BLOCK_TYPES, type EmbedData, type SectionData } from './sections';

export interface PageRecord {
  path: string;
  title: string | null;
  hidden?: boolean;
  kind?: 'content' | 'full-embed';
  removed?: boolean;
  redirectTo?: string;
  sameAs?: string;
  footer?: boolean;
  sections?: SectionData[];
  embed?: EmbedData | null;
}

interface PagesFile {
  site: { footer: { sections: SectionData[] } };
  pages: PageRecord[];
}

const data = pagesJson as unknown as PagesFile;

function fail(message: string): never {
  throw new Error(`src/data/pages.json: ${message}`);
}

function checkSections(where: string, sections: SectionData[]) {
  for (const s of sections) {
    for (const b of s.blocks) {
      if (!(BLOCK_TYPES as readonly string[]).includes(b.type)) fail(`${where}, section ${s.id}: unknown block type "${b.type}"`);
      if (b.type === 'embed' && !b.embed?.src) fail(`${where}, section ${s.id}: embed block without an embed`);
      if (b.type === 'icons' && !b.items?.length) fail(`${where}, section ${s.id}: icons block without items`);
    }
  }
}

checkSections('footer', data.site.footer.sections);
for (const p of data.pages) {
  if (p.removed || p.sameAs) continue;
  if (p.kind === 'full-embed' && !p.embed?.src) fail(`${p.path} is a full-page embed without an embed`);
  if (p.kind === 'content') checkSections(p.path, p.sections ?? []);
  if (p.kind !== 'content' && p.kind !== 'full-embed') fail(`${p.path} has no kind`);
}

export const pageRecords: PageRecord[] = data.pages;
export const footerSections: SectionData[] = data.site.footer.sections;

export function pageRecord(path: string): PageRecord {
  return pageRecords.find((p) => p.path === path) ?? fail(`no page "${path}"`);
}

export function builtPages(): PageRecord[] {
  return pageRecords.filter((p) => !p.removed && !p.sameAs);
}

export function redirects(): { from: string; to: string }[] {
  return pageRecords.filter((p) => p.removed && p.redirectTo).map((p) => ({ from: p.path, to: p.redirectTo! }));
}
