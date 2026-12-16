import { createInterface, type Interface } from 'node:readline/promises';
import { distance } from 'fastest-levenshtein';
import { Tx, loadSiteData, relPath, splitNames } from './ingest/site-data.ts';

const USAGE = `Help people find a game: add another name for it to the search.

  pnpm add-alias                         asks you everything
  pnpm add-alias <game> "<name>" …       one or more names

<game> is its title, part of its title, or its address. For example:

  pnpm add-alias "amoung us" "among us"
  pnpm add-alias /games/flash/fnaf "five nights at freddy's"

The names are only used by search.`;

type Entry = {
  file: string;
  data: { title: string; slug?: string; path?: string; aliases?: string[] };
};

type Found = { matched: boolean; entries: Entry[] };

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  if (args.some((a) => a === '--help' || a === '-h')) return console.log(USAGE);
  const [game, ...names] = args;
  const { games, emulators } = await loadSiteData();
  const entries: Entry[] = [...games, ...emulators];

  if (game && names.length) return addNames(onlyMatch(entries, game), names, entries);
  if (!process.stdin.isTTY) throw new Error(USAGE);
  await askForNames(entries, game);
}

async function askForNames(entries: Entry[], first?: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => {
    console.log();
    process.exit(130);
  });
  let game = first ?? (await rl.question('\nWhich game? (its title, part of it, or its address): '));
  while (game.trim()) {
    const entry = await pickGame(rl, entries, game);
    if (entry) {
      console.log(`\n${describe(entry)}`);
      if (entry.data.aliases?.length) console.log(`  it already has: ${entry.data.aliases.join(', ')}`);
      const answer = await rl.question('What else do people call it? (separate names with commas): ');
      addNames(entry, splitNames(answer), entries);
    }
    game = await rl.question('\nAnother game? (or press Enter to finish): ');
  }
  rl.close();
}

async function pickGame(rl: Interface, entries: Entry[], query: string): Promise<Entry | null> {
  const { matched, entries: found } = findGames(entries, query);
  if (found.length === 1 && matched) return found[0];
  console.log(matched ? '\nWhich one?' : `\nThere's no "${query.trim()}" here. Did you mean:`);
  found.forEach((e, i) => console.log(`  ${i + 1}) ${describe(e)}`));
  const n = Number(await rl.question('Type its number (or press Enter to go back): '));
  return found[n - 1] ?? null;
}

function onlyMatch(entries: Entry[], query: string): Entry {
  const { matched, entries: found } = findGames(entries, query);
  if (found.length === 1 && matched) return found[0];
  const list = found.map((e) => `  ${describe(e)}`).join('\n');
  throw new Error(
    matched
      ? `"${query}" matches more than one game. Use the address of the one you mean:\n${list}`
      : `There's no "${query}" here. Did you mean one of these?\n${list}`,
  );
}

function findGames(entries: Entry[], query: string): Found {
  const address = addressIn(query);
  const byAddress = entries.filter((e) => address && e.data.path === address);
  if (byAddress.length) return { matched: true, entries: byAddress };

  const key = letters(address?.split('/').pop() ?? query);
  const names = (e: Entry) => [e.data.title, e.data.slug ?? '', ...(e.data.aliases ?? [])].map(letters);
  const ways: ((e: Entry) => boolean)[] = [
    (e) => letters(e.data.title) === key,
    (e) => names(e).includes(key),
    (e) => names(e).some((n) => n.includes(key)),
  ];
  for (const matches of ways) {
    const found = entries.filter((e) => key && matches(e));
    if (found.length) return { matched: true, entries: found };
  }

  const howFar = (e: Entry) => Math.min(...names(e).map((n) => distance(n, key)));
  const closest = [...entries].sort((a, b) => howFar(a) - howFar(b)).slice(0, 5);
  return { matched: false, entries: closest };
}

function addressIn(query: string): string | undefined {
  const address = query.match(/\/(games|emulators)\/[^?#]*/)?.[0].replace(/\/+$/, '');
  try {
    return address && decodeURI(address);
  } catch {
    return address;
  }
}

function addNames(entry: Entry, names: string[], entries: Entry[]) {
  const { title, aliases = [], ...rest } = entry.data;
  const added: string[] = [];
  for (const name of names.map((n) => n.trim().replace(/\s+/g, ' ')).filter(Boolean)) {
    const known = [title, ...aliases, ...added].find((n) => words(n) === words(name));
    if (known) console.log(`  "${name}" already works! (capitals, accents and apostrophes don't matter)`);
    else added.push(name);
  }
  if (!added.length) return console.log('  nothing to add');

  entry.data = { title, aliases: [...aliases, ...added], ...rest };
  new Tx().writeJson(entry.file, entry.data);
  console.log(`  added to ${describe(entry)}: ${added.join(', ')}`);
  for (const name of added)
    for (const other of entries.filter((e) => e !== entry && sharesName(e, name)))
      console.log(`  btw, "${name}" also finds ${describe(other)}`);
  console.log(`  saved in ${relPath(entry.file)}. Commit it and open a pull request :)`);
}

function sharesName(e: Entry, name: string) {
  return [e.data.title, ...(e.data.aliases ?? [])].some((n) => words(n) === words(name));
}

function describe(e: Entry) {
  return `${e.data.title} (${e.data.path ?? relPath(e.file)})`;
}

function words(s: string) {
  return s
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function letters(s: string) {
  return words(s).replace(/ /g, '');
}

main().catch((e) => {
  console.error(String(e?.message ?? e));
  process.exit(1);
});
