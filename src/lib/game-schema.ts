import { z } from 'astro/zod';
import { CATEGORIES } from './categories';

export const EMBED_TYPES = ['hosted', 'iframe', 'swf', 'rom', 'html', 'link'] as const;
export const KINDS = ['flash', 'emulated', 'port', 'unity', 'html5', 'loader', 'unknown'] as const;

export const embedSchema = z
  .strictObject({
    type: z.enum(EMBED_TYPES),
    src: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    core: z.string().min(1).optional(),
  })
  .refine((e) => e.type !== 'rom' || !!e.core, { message: 'embed.type "rom" needs a "core"', path: ['core'] });

const kind = z.enum(KINDS);
export const slugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'slug must be lowercase letters!, digits, "-" or "_"');
const style = z.union([z.literal(1), z.literal(2), z.literal(3)]);
const aliases = z.array(z.string().trim().min(1));
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD pls');

export const gameSchema = z
  .strictObject({
    title: z.string().min(1),
    aliases: aliases.optional(),
    category: z.enum(CATEGORIES),
    subcategory: slugSchema.optional(),
    slug: slugSchema.optional(),
    path: z.string().startsWith('/').optional(),
    thumbnail: z.string().optional(),
    description: z.string().optional(),
    embed: embedSchema,
    added: date.optional(),
    featured: z.boolean().optional(),
    popular: z.number().int().positive().optional(),
    popularLabel: z.string().min(1).optional(),
    order: z.number().int().nonnegative().optional(),
    hidden: z.boolean().optional(),
    footer: z.boolean().optional(),
    kind: kind.optional(),
    raw: z.boolean().optional(),
    style: style.optional(),
  })
  .refine((g) => !g.popularLabel || g.popular !== undefined, {
    message: '"popularLabel" needs "popular" btw',
    path: ['popularLabel'],
  });

export const emulatorSchema = z.strictObject({
  title: z.string().min(1),
  aliases: aliases.optional(),
  slug: slugSchema.optional(),
  path: z.string().startsWith('/').optional(),
  description: z.string().optional(),
  embed: embedSchema,
  order: z.number().int().nonnegative().optional(),
  hidden: z.boolean().optional(),
  footer: z.boolean().optional(),
  kind: kind.optional(),
  raw: z.boolean().optional(),
  style: style.optional(),
});

export type EmbedData = z.infer<typeof embedSchema>;
export type GameData = z.infer<typeof gameSchema>;
export type EmbedType = (typeof EMBED_TYPES)[number];
export type Kind = (typeof KINDS)[number];
