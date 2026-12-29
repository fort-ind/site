import source from '../content/whatsnew.md?raw';
import { NEW_GAMES_MARKER, parseChangelog, type Changelog, type Release } from './changelog';
import { newGames } from './games';

let parsed: Changelog | undefined;

function changelog(): Changelog {
  parsed ??= parseChangelog(source);
  return parsed;
}

async function releaseHtml(release: Release, newer: Release[]): Promise<string> {
  if (!release.html.includes(NEW_GAMES_MARKER)) return release.html;
  const until = newer.findLast((r) => r.newGamesSince)?.newGamesSince;
  const games = await newGames(release.newGamesSince, until);
  return release.html.replace(NEW_GAMES_MARKER, () => games);
}

export async function latestRelease(): Promise<{ name: string; note: string; html: string }> {
  const { note, releases } = changelog();
  return { name: releases[0].name, note, html: await releaseHtml(releases[0], []) };
}

export function olderReleases(): Promise<{ id: string; name: string; html: string }[]> {
  const { releases } = changelog();
  return Promise.all(
    releases.slice(1).map(async (release, i) => ({
      id: `release-${release.name
        .split(/<[^>]*>/)
        .join('')
        .replace(/[^\w]+/g, '-')}`,
      name: release.name,
      html: await releaseHtml(release, releases.slice(0, i + 1)),
    })),
  );
}
