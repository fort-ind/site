import { defineConfig } from 'astro/config';
import site from './src/data/site.json' with { type: 'json' };
import siteFiles from './src/integrations/site-files.ts';

export default defineConfig({
  site: site.siteUrl,
  output: 'static',
  trailingSlash: 'never',
  build: { format: 'file' },
  compressHTML: false,
  integrations: [siteFiles()],
});
