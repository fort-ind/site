import pagesJson from '../data/pages.json';
import { BLOCK_TYPES, CHANGELOG_PARTS, type EmbedData, type SectionData } from './sections';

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

const COLUMNS = { lg: 12, md: 6, sm: 4 } as const;

function checkSections(where: string, sections: SectionData[]) {
  for (const s of sections) {
    const at = `${where}, section ${s.id}`;
    if (!Array.isArray(s.rows)) fail(`${at}: "rows" must be a list`);
    if (s.changelog && !CHANGELOG_PARTS.includes(s.changelog))
      fail(`${at}: "changelog" must be one of ${CHANGELOG_PARTS.join(', ')}, not "${s.changelog}"`);
    for (const row of s.rows) {
      for (const cell of row.cells) {
        for (const [size, columns] of Object.entries(COLUMNS)) {
          const span = cell.span?.[size as keyof typeof COLUMNS];
          if (!Number.isInteger(span) || span < 1 || span > columns)
            fail(`${at}: span.${size} must be a whole number from 1 to ${columns}`);
        }
        for (const size of cell.hide ?? []) {
          if (!(size in COLUMNS)) fail(`${at}: hide can only list "lg", "md" or "sm", not "${size}"`);
        }
        if (!Array.isArray(cell.blocks)) fail(`${at}: "blocks" must be a list (use [] for an empty cell)`);
        for (const b of cell.blocks) {
          if (!(BLOCK_TYPES as readonly string[]).includes(b.type)) fail(`${at}: unknown block type "${b.type}"`);
          if (b.type === 'embed' && !b.embed?.src) fail(`${at}: embed block without an embed`);
          if (b.type === 'icons' && !b.items?.length) fail(`${at}: icons block without items`);
        }
      }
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
