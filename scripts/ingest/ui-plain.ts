import { createInterface, type Interface } from 'node:readline';
import type { Check, Choice, Line, Progress, Question, Tone, Ui } from './ui.ts';

export class PlainUi implements Ui {
  private input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin;
  private output: NodeJS.WritableStream = process.stdout;
  private rl: Interface | null = null;
  private lines: string[] = [];
  private waiting: ((line: string | null) => void) | null = null;
  private ended = false;

  progress: Progress = {
    step: (text) => console.log(`  ${text} …`),
    count: () => {},
    end: (text) => {
      if (text) console.log(`  ${text}`);
    },
  };

  async open() {}

  say(text: string, tone: Tone = 'info') {
    if (tone === 'warn') console.warn(`warning: ${text}`);
    else if (tone === 'bad') console.error(text);
    else console.log(text);
  }

  block(title: string, lines: Line[], tone: Tone = 'info') {
    const body = lines.map((l) => (typeof l === 'string' ? l : `${`${l[0]}:`.padEnd(14)}${l[1]}`));
    const text = `\n${[title, ...body.map((l) => `  ${l}`)].join('\n')}`;
    if (tone === 'bad') console.error(text);
    else console.log(text);
  }

  askForGame(check: Check): Promise<string> {
    return this.ask('Game .html file, folder, game .json or URL (drag the file here, or Enter to stop)', { check });
  }

  async ask(message: string, { fallback = '', example, check }: Question = {}): Promise<string> {
    const question = example ? `${message} (${example})` : message;
    for (;;) {
      this.output.write('\n');
      const answer = await this.read(question, fallback);
      const problem = answer === fallback ? null : await check?.(answer);
      if (!problem) return answer;
      this.output.write(`  ${problem}. Try again.\n`);
    }
  }

  async choose<T extends string>(message: string, choices: Choice<T>[], fallback: T): Promise<T> {
    this.list(message, choices);
    const usual = String(choices.findIndex((c) => c.value === fallback) + 1);
    for (;;) {
      const answer = await this.read('pick a number, or press Enter for', usual);
      const picked = pick(choices, answer);
      if (picked) return picked.value;
      if (this.ended) return fallback;
      this.output.write(`  "${answer}" isn't one of the choices\n`);
    }
  }

  async tick<T extends string>(message: string, choices: Choice<T>[]): Promise<T[]> {
    this.list(message, choices);
    for (;;) {
      const answer = await this.read('type their numbers separated by commas, or press Enter to skip', '');
      const words = answer.split(/[\s,]+/).filter(Boolean);
      const wrong = words.find((w) => !pick(choices, w));
      if (!wrong) return choices.filter((c) => words.some((w) => pick(choices, w) === c)).map((c) => c.value);
      this.output.write(`  "${wrong}" isn't one of the choices\n`);
    }
  }

  async close(text: string) {
    this.rl?.close();
    console.log(`\n${text}`);
  }

  stopped(text: string) {
    console.error(text);
  }

  private list(message: string, choices: Choice<string>[]) {
    this.output.write(`\n${message}\n`);
    choices.forEach((c, i) => this.output.write(`  ${i + 1}) ${c.label ?? c.value}${c.hint ? `  (${c.hint})` : ''}\n`));
  }

  private async read(question: string, fallback: string): Promise<string> {
    if (this.ended) return fallback;
    const prompt = `${question}${fallback ? ` [${fallback}]` : ''}: `;
    const line = this.input.isTTY ? await this.readTty(prompt) : await this.readPiped(prompt);
    if (line === null) this.ended = true;
    return line?.trim() || fallback;
  }

  private readTty(prompt: string): Promise<string | null> {
    return new Promise((resolve) => {
      const rl = createInterface({ input: this.input, output: this.output, terminal: true });
      let answered = false;
      rl.on('SIGINT', () => {
        rl.close();
        this.output.write('\n');
        process.exit(130);
      });
      rl.on('close', () => {
        if (answered) return;
        answered = true;
        this.output.write('\n');
        resolve(null);
      });
      rl.question(prompt, (answer) => {
        answered = true;
        rl.close();
        resolve(answer);
      });
    });
  }

  private async readPiped(prompt: string): Promise<string | null> {
    this.listenToPipe();
    this.output.write(prompt);
    const line = this.lines.length
      ? this.lines.shift()!
      : this.ended
        ? null
        : await new Promise<string | null>((resolve) => (this.waiting = resolve));
    this.output.write(`${line ?? ''}\n`);
    return line;
  }

  private listenToPipe() {
    if (this.rl) return;
    this.rl = createInterface({ input: this.input, terminal: false });
    this.rl.on('line', (line) => {
      const waiting = this.waiting;
      this.waiting = null;
      if (waiting) waiting(line);
      else this.lines.push(line);
    });
    this.rl.on('close', () => {
      this.ended = true;
      this.waiting?.(null);
      this.waiting = null;
    });
  }
}

function pick<T extends string>(choices: Choice<T>[], answer: string): Choice<T> | undefined {
  return choices[Number(answer) - 1] ?? choices.find((c) => c.value.toLowerCase() === answer.toLowerCase());
}
