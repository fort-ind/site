import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const embed = z
  .strictObject({
    type: z.enum(['hosted', 'iframe', 'swf', 'rom', 'html', 'link']),
    src: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    core: z.string().min(1).optional(),
  })
  .refine((e) => e.type !== 'rom' || !!e.core, { message: 'embed.type "rom" needs a "core"', path: ['core'] });

const kind = z.enum(['flash', 'emulated', 'port', 'unity', 'html5', 'loader', 'unknown']);
const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'slug must be lowercase letters, digits, "-" or "_"');
const style = z.union([z.literal(1), z.literal(2), z.literal(3)]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');

const games = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/games' }),
  schema: z
    .strictObject({
      title: z.string().min(1),
      category: z.enum(['html', 'codepen', 'flash', 'retro', 'minecraft', 'doodles']),
      subcategory: slug.optional(),
      slug: slug.optional(),
      path: z.string().startsWith('/').optional(),
      thumbnail: z.string().optional(),
      description: z.string().optional(),
      embed,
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
      message: '"popularLabel" needs "popular"',
      path: ['popularLabel'],
    }),
});

const emulators = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/emulators' }),
  schema: z.strictObject({
    title: z.string().min(1),
    slug: slug.optional(),
    path: z.string().startsWith('/').optional(),
    description: z.string().optional(),
    embed,
    order: z.number().int().nonnegative().optional(),
    hidden: z.boolean().optional(),
    footer: z.boolean().optional(),
    kind: kind.optional(),
    raw: z.boolean().optional(),
    style: style.optional(),
  }),
});

export const collections = { games, emulators };
