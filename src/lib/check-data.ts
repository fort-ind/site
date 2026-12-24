import type { z } from 'astro/zod';

export function checkData<T extends z.ZodType>(file: string, schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const problems = result.error.issues.map(({ path, message }) => `  ${path.join(' > ') || 'whole file'}: ${message}`);
  throw new Error(`${file} has a problem:\n${problems.join('\n')}`);
}
