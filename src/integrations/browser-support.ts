import type { AcceptedPlugin, Plugin } from 'postcss';
import postcssPresetEnv from 'postcss-preset-env';

const OLDEST_BROWSERS = { chrome: 61, edge: 79, firefox: 60, safari: 11, ios: 11 };
const BEER_LAYER = 'beer';
const LAYER_BOOST = ':not(#\\#)';
const NEWER_SELECTORS =
  /:has\(|:where\(|:dir\(|:focus-visible|:popover-open|::backdrop|::details-content|::-webkit-|::-moz-/;

const browserslistName = (name: string) => (name === 'ios' ? 'ios_saf' : name);

export const cssTarget = Object.entries(OLDEST_BROWSERS).map(([name, version]) => `${name}${version}`);

const declareBeerLayer: Plugin = {
  postcssPlugin: 'declare-beer-layer',
  Once(root, { AtRule }) {
    if (root.toString().includes(LAYER_BOOST)) return;
    root.prepend(new AtRule({ name: 'layer', params: BEER_LAYER }));
  },
};

const splitNewerSelectors: Plugin = {
  postcssPlugin: 'split-newer-selectors',
  OnceExit(root) {
    root.walkRules((rule) => {
      const newer = rule.selectors.filter((selector) => NEWER_SELECTORS.test(selector));
      if (!newer.length || rule.selectors.length === 1) return;
      const older = rule.selectors.filter((selector) => !NEWER_SELECTORS.test(selector));
      if (older.length) rule.cloneBefore({ selectors: older });
      for (const selector of newer) rule.cloneBefore({ selectors: [selector] });
      rule.remove();
    });
  },
};

export const postcssPlugins: AcceptedPlugin[] = [
  declareBeerLayer,
  postcssPresetEnv({
    browsers: Object.entries(OLDEST_BROWSERS).map(([name, version]) => `${browserslistName(name)} >= ${version}`),
    enableClientSidePolyfills: false,
  }),
  splitNewerSelectors,
];
