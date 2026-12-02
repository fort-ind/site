const SPANS: Record<string, number> = {
  R6PoUb: 1,
  ibL1re: 2,
  c5RTEf: 3,
  II5mzb: 4,
  wNfPc: 5,
  qWD73c: 6,
  OwsYgb: 7,
  OiUrBf: 8,
  Clt0zb: 9,
  EehZO: 10,
  zQtlcf: 11,
  uQSCkd: 12,
};

const BREAKPOINTS = [
  { key: 'lg', prefix: 'hJDwNd', columns: 12 },
  { key: 'md', prefix: 'pSzOP', columns: 6 },
  { key: 'sm', prefix: 'purZT', columns: 4 },
] as const;

export type CellSize = Record<'lg' | 'md' | 'sm', { width: number; span: number }>;

export function cellSize(colClass: string | undefined): CellSize {
  const out = {} as CellSize;
  for (const bp of BREAKPOINTS) {
    const code = colClass?.match(new RegExp(`(?:^|\\s)${bp.prefix}-AhqUyc-(\\w+)`))?.[1];
    const span = Math.min(code ? (SPANS[code] ?? bp.columns) : bp.columns, bp.columns);
    out[bp.key] = { width: (span / bp.columns) * 100, span };
  }
  return out;
}

export function cellRoomy(colClass: string | undefined): boolean {
  return /(?:^|\s)(?:yYI8W|HQwdzb)(?:\s|$)/.test(colClass ?? '');
}

export function cellStyle(colClass: string | undefined): string {
  const s = cellSize(colClass);
  return (['lg', 'md', 'sm'] as const).map((k) => `--w-${k}:${+s[k].width.toFixed(4)}%;--span-${k}:${s[k].span}`).join(';');
}
