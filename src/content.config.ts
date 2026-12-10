import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { emulatorSchema, gameSchema } from './lib/game-schema';

const games = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/games' }),
  schema: gameSchema,
});

const emulators = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/emulators' }),
  schema: emulatorSchema,
});

export const collections = { games, emulators };
