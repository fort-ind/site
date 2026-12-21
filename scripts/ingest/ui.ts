import { PlainUi } from './ui-plain.ts';
import { SparkleUi } from './ui-sparkle.ts';

export type Choice<T extends string> = { value: T; label?: string; hint?: string };
export type Check = (answer: string) => string | null | Promise<string | null>;
export type Question = { fallback?: string; example?: string; check?: Check };
export type Tone = 'info' | 'good' | 'warn' | 'bad';
export type Line = string | [name: string, value: string];

export type Progress = {
  step(text: string, size?: { seconds?: number; total?: number }): void;
  count(done: number): void;
  end(text?: string, ok?: boolean): void;
};

export type Ui = {
  progress: Progress;
  open(): Promise<void>;
  say(text: string, tone?: Tone): void;
  block(title: string, lines: Line[], tone?: Tone): void;
  askForGame(check: Check): Promise<string>;
  ask(message: string, question?: Question): Promise<string>;
  choose<T extends string>(message: string, choices: Choice<T>[], fallback: T): Promise<T>;
  tick<T extends string>(message: string, choices: Choice<T>[]): Promise<T[]>;
  close(text: string, party?: boolean): Promise<void>;
  stopped(text: string): void;
};

export function makeUi(ci: boolean): Ui {
  const terminal = !!process.stdin.isTTY && !!process.stdout.isTTY && process.env.TERM !== 'dumb';
  return terminal && !ci && process.env.CI !== 'true' ? new SparkleUi() : new PlainUi();
}
