import { defineConfig } from 'astro/config';
import site from './src/data/site.json' with { type: 'json' };
import siteFiles from './src/integrations/site-files.ts';
import { cssTarget, postcssPlugins } from './src/integrations/browser-support.ts';

export default defineConfig({
  site: site.siteUrl,
  output: 'static',
  trailingSlash: 'never',
  build: { format: 'file' },
  compressHTML: false,
  integrations: [siteFiles()],
  vite: {
    build: { cssTarget },
    css: { postcss: { plugins: postcssPlugins } },
  },
});
