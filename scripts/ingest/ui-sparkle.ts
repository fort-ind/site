import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters, styleText } from 'node:util';
import * as clack from '@clack/prompts';
import type { Check, Choice, Line, Progress, Question, Tone, Ui } from './ui.ts';

const COLORS = ['magenta', 'magentaBright', 'cyan', 'cyanBright'] as const;
const STARS = clack.unicode ? ['✦', '✧', '⋆', '✧'] : ['*', '+', '.', '+'];
const [BAR_FULL, BAR_EMPTY] = clack.unicode ? ['━', '─'] : ['=', '-'];
const BAR_SIZE = 24;
const ALMOST = 0.97;
const SHOW_CURSOR = '\x1b[?25h';
const CLEAR_LINE = '\r\x1b[2K';

const star = (i: number) => styleText(COLORS[i % COLORS.length], STARS[i % STARS.length]);
const stars = (i: number) => [star(i), star(i + 1), star(i + 2)].join(' ');
const dim = (text: string) => styleText('dim', text);

export class SparkleUi implements Ui {
  progress = new SparkleProgress();

  async open() {
    await twinkle(`${styleText('gray', clack.S_BAR_START)}  `, styleText('bold', 'fort.ind games: add a game'));
  }

  say(text: string, tone: Tone = 'info') {
    logger(tone)(wrap(text, 0).join('\n'));
  }

  block(title: string, lines: Line[], tone: Tone = 'info') {
    const nameWidth = Math.max(0, ...lines.map((l) => (typeof l === 'string' ? 0 : l[0].length + 2)));
    const body = lines.flatMap((line) => {
      if (typeof line === 'string') return wrap(line, line.match(/^\s*(- )?/)![0].length);
      const [first, ...rest] = wrap(line[0].padEnd(nameWidth) + line[1], nameWidth);
      return [dim(first.slice(0, nameWidth)) + first.slice(nameWidth), ...rest];
    });
    logger(tone)([styleText('bold', title), ...body].join('\n'));
  }

  async askForGame(check: Check): Promise<string> {
    const how = await this.choose(
      "Where's the game?",
      [
        { value: 'browse', label: 'Find it on this computer' },
        { value: 'paste', label: 'Paste a link or a path', hint: 'or drag the file into this window' },
      ],
      'browse',
    );
    if (how === 'browse') return browse();
    return this.ask('Paste the link or path, or drag the game here', {
      example: 'an .html file, a folder, a game .json or a URL',
      check,
    });
  }

  async ask(message: string, { fallback = '', example, check }: Question = {}): Promise<string> {
    const answer = await clack.text({
      message,
      placeholder: example,
      initialValue: fallback,
      defaultValue: fallback,
      validate: (value) => {
        const typed = value?.trim() ?? '';
        const problem = typed && typed !== fallback ? check?.(typed) : null;
        return problem instanceof Promise ? problem.then((p) => p ?? undefined) : (problem ?? undefined);
      },
    });
    return orStop(answer).trim() || fallback;
  }

  async choose<T extends string>(message: string, choices: Choice<T>[], fallback: T): Promise<T> {
    const picked = await clack.select<string>({ message, options: options(choices), initialValue: fallback });
    return orStop(picked) as T;
  }

  async tick<T extends string>(message: string, choices: Choice<T>[]): Promise<T[]> {
    const picked = await clack.multiselect<string>({ message, options: options(choices), required: false });
    return orStop(picked) as T[];
  }

  async close(text: string, party = false) {
    if (!party) return clack.outro(text);
    console.log(styleText('gray', clack.S_BAR));
    await twinkle(`${styleText('gray', clack.S_BAR_END)}  `, styleText('bold', text), 14);
    console.log();
  }

  stopped(text: string) {
    this.progress.cancel();
    process.stdout.write(SHOW_CURSOR);
    clack.cancel(text);
  }
}

class SparkleProgress implements Progress {
  private live: { spinner: clack.SpinnerResult; text: string; total: number; timer?: NodeJS.Timeout } | null = null;

  step(text: string, { seconds = 0, total = 0 }: { seconds?: number; total?: number } = {}) {
    this.end();
    const hasBar = seconds > 0 || total > 0;
    const spinner = clack.spinner({
      frames: STARS.map((_, i) => star(i)),
      styleFrame: (frame) => frame,
      delay: 120,
      indicator: hasBar ? 'timer' : 'dots',
    });
    spinner.start(hasBar ? withBar(text, 0) : text);
    const started = performance.now();
    const timer = seconds
      ? setInterval(() => {
          const elapsed = (performance.now() - started) / 1000;
          spinner.message(withBar(text, Math.min(ALMOST, elapsed / seconds)));
        }, 200)
      : undefined;
    this.live = { spinner, text, total, timer };
  }

  count(done: number) {
    if (!this.live?.total) return;
    const { spinner, text, total } = this.live;
    spinner.message(withBar(text, Math.min(1, done / total)));
  }

  end(text?: string, ok = true) {
    const live = this.take();
    if (live) live.spinner[ok ? 'stop' : 'error'](text ?? live.text);
    else if (text) logger(ok ? 'good' : 'bad')(text);
  }

  cancel() {
    const live = this.take();
    live?.spinner.cancel(live.text);
  }

  private take() {
    const live = this.live;
    this.live = null;
    clearInterval(live?.timer);
    return live;
  }
}

function withBar(text: string, share: number): string {
  const full = Math.round(share * BAR_SIZE);
  const bar = styleText('magenta', BAR_FULL.repeat(full)) + dim(BAR_EMPTY.repeat(BAR_SIZE - full));
  return `${text}  ${bar} ${String(Math.floor(share * 100)).padStart(3)}%`;
}

async function twinkle(prefix: string, text: string, frames = 7) {
  const line = (i: number) => `${prefix}${stars(i)}  ${text}  ${stars(i + 1)}`;
  const fits = stripVTControlCharacters(line(0)).length < (process.stdout.columns ?? 80);
  if (fits && !process.env.ACCESSIBLE)
    for (let i = 0; i < frames; i++) {
      process.stdout.write(CLEAR_LINE + line(i));
      await sleep(90);
    }
  process.stdout.write(`${fits ? CLEAR_LINE : ''}${line(frames)}\n`);
}

function logger(tone: Tone): (text: string) => void {
  if (tone === 'good') return clack.log.success;
  if (tone === 'warn') return clack.log.warn;
  if (tone === 'bad') return clack.log.error;
  return clack.log.info;
}

function wrap(text: string, indent: number): string[] {
  const width = Math.max(30, (process.stdout.columns ?? 80) - 4);
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = paragraph;
    while (line.length > width) {
      const space = line.lastIndexOf(' ', width);
      const cut = space > indent ? space : line.indexOf(' ', width);
      if (cut < 0) break;
      lines.push(line.slice(0, cut));
      line = ' '.repeat(indent) + line.slice(cut + 1);
    }
    lines.push(line);
  }
  return lines;
}

function options(choices: Choice<string>[]) {
  return choices.map((c) => ({ value: c.value, label: c.label ?? c.value, hint: c.hint }));
}

function orStop<T>(answer: T | typeof clack.CANCEL_SYMBOL): T {
  if (clack.isCancel(answer)) process.exit(130);
  return answer as T;
}

type Spot = { path: string; use: boolean };
type SpotOption = { value: Spot; label: string; hint?: string };

async function browse(): Promise<string> {
  const downloads = path.join(homedir(), 'Downloads');
  let folder = existsSync(downloads) ? downloads : homedir();
  for (;;) {
    const spot = orStop(
      await clack.autocomplete<Spot>({
        message: `Pick the game  ${dim(folder)}`,
        options: spotsIn(folder),
        placeholder: 'type to search',
        maxItems: 12,
        filter: (search, option) => (option.label ?? '').toLowerCase().includes(search.toLowerCase()),
      }),
    );
    if (spot.use) return spot.path;
    folder = spot.path;
  }
}

function spotsIn(folder: string): SpotOption[] {
  const spots: SpotOption[] = [];
  if (existsSync(path.join(folder, 'index.html')))
    spots.push({ value: { path: folder, use: true }, label: 'Use this whole folder', hint: 'it has an index.html' });
  const entries = visibleEntries(folder);
  const games = entries
    .filter((e) => e.isFile() && /\.html?$/i.test(e.name))
    .map((e) => ({ name: e.name, path: path.join(folder, e.name) }))
    .map((e) => ({ ...e, changed: statSync(e.path, { throwIfNoEntry: false })?.mtime ?? new Date(0) }))
    .sort((a, b) => b.changed.getTime() - a.changed.getTime());
  for (const g of games)
    spots.push({ value: { path: g.path, use: true }, label: g.name, hint: g.changed.toLocaleDateString() });
  for (const e of entries.filter((x) => x.isDirectory()))
    spots.push({ value: { path: path.join(folder, e.name), use: false }, label: `${e.name}${path.sep}` });
  const parent = path.dirname(folder);
  if (parent !== folder)
    spots.push({ value: { path: parent, use: false }, label: `..${path.sep}`, hint: 'go back up' });
  return spots;
}

function visibleEntries(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((e) => !/^[.$]/.test(e.name));
  } catch {
    return [];
  }
}
