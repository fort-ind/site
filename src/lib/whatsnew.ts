import source from '../content/whatsnew.md?raw';
import { NEW_GAMES_MARKER, parseChangelog, type Changelog, type Release } from './changelog';
import { newGames } from './games';
import type { SectionBlock, SectionData } from './sections';

let parsed: Changelog | undefined;

function changelog(): Changelog {
  parsed ??= parseChangelog(source);
  return parsed;
}

function fullWidth(block: SectionBlock, roomy: boolean): SectionData['rows'] {
  return [{ cells: [{ span: { lg: 12, md: 6, sm: 4 }, roomy, blocks: [block] }] }];
}

async function releaseHtml(release: Release, newer: Release[]): Promise<string> {
  if (!release.html.includes(NEW_GAMES_MARKER)) return release.html;
  const until = newer.findLast((r) => r.newGamesSince)?.newGamesSince;
  const games = await newGames(release.newGamesSince, until);
  return release.html.replace(NEW_GAMES_MARKER, () => games);
}

function versionSection(section: SectionData): SectionData {
  const { note, releases } = changelog();
  const title = `Version ${releases[0].name}`;
  const html = `<h1 style="text-align: center"><span style="font-weight: 300">${title}</span></h1>`;
  const block: SectionBlock = note ? { type: 'collapsible', html, body: note } : { type: 'text', html };
  return { ...section, rows: fullWidth(block, true) };
}

async function latestSection(section: SectionData): Promise<SectionData> {
  const html = await releaseHtml(changelog().releases[0], []);
  return { ...section, rows: fullWidth({ type: 'text', html }, false) };
}

function olderSections(section: SectionData): Promise<SectionData[]> {
  const { releases } = changelog();
  return Promise.all(
    releases.slice(1).map(async (release, i) => ({
      ...section,
      id: `release-${release.name.replace(/<[^>]*>/g, '').replace(/[^\w]+/g, '-')}`,
      rows: fullWidth(
        {
          type: 'collapsible',
          html: `<h2>${release.name} release notes</h2>`,
          body: await releaseHtml(release, releases.slice(0, i + 1)),
        },
        true,
      ),
    })),
  );
}

export async function withChangelog(sections: SectionData[]): Promise<SectionData[]> {
  const out = await Promise.all(
    sections.map(async (section) => {
      if (section.changelog === 'version') return versionSection(section);
      if (section.changelog === 'latest') return latestSection(section);
      if (section.changelog === 'older') return olderSections(section);
      return section;
    }),
  );
  return out.flat();
}
