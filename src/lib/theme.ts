import themesJson from '../data/themes.json';
import site from '../data/site.json';
import textColorsJson from '../data/text-colors.json';

const STYLE_KEYS = [
  'title',
  'heading',
  'subheading',
  'normal',
  'small',
  'link',
  'btnFilled',
  'btnFilledText',
  'btnFilledBorder',
  'btnOutlined',
  'btnText',
  'dot',
  'divider',
  'tint',
  'tintOutline',
  'border',
  'icon',
] as const;

type StyleKey = (typeof STYLE_KEYS)[number];
export type SectionTokens = Record<StyleKey, string> & { bg?: string };

export interface Banner {
  liveText: string | null;
  pages: string[];
  bg: string;
  color: string;
  height: string;
  button: { text: string; href: string; color: string; border: string; bg: string };
}

export interface Theme {
  accent: string;
  accentOn: string;
  accentAlt: string;
  pageBackground: string;
  footerBand: string;
  headerOverlay: string;
  sectionOverlayOpacity: Record<string, number>;
  styles: Record<'1' | '2' | '3', SectionTokens & { bg: string }>;
  imageSection: SectionTokens;
  lightImageSection: SectionTokens;
  nav: {
    bg: string;
    drawerBg: string;
    text: string;
    hoverText: string;
    textOverImage: string | null;
    selected: string;
    selectedText: string;
    selectedWeight: number;
    topNavSelection: 'background' | 'bold';
    transparentAtTop: boolean;
    mobileBarTop: string;
    mobileBar: string;
    focusBg: string;
  };
  type: {
    titleSize: string;
    titleLineHeight: number;
    headingSize: string;
    subheadingSize: string;
    bodySize: string;
    smallSize: string;
    bodyWeight: number;
    headingWeight: number;
    titleLightWeight: number;
    titlePlainWeight: number;
    bodyAlign: string;
    buttonSize: string;
    buttonWeight: number;
    buttonHeight: string;
    navSize: string;
  };
  layout: {
    contentMaxWidth: string;
    headerPadTop: string;
    headerPadBottom: string;
    headerHeight: string;
    headerHeightLarge: string;
  };
  headerImage: string | null;
  sectionImages?: Record<string, string>;
  bannerText: string | null;
  banner: Banner | null;
  favicons: Record<string, string>;
  appleTouchIcon: string | null;
  logo: string;
  capturedAt?: string;
}

export const themes = themesJson as unknown as Record<string, Theme>;
export const themeNames = Object.keys(themes);
export const textColors = textColorsJson as Record<string, Record<string, string>>;

function fail(msg: string): never {
  throw new Error(`[themes] ${msg}`);
}

function keyPaths(v: unknown, prefix = ''): string[] {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return [prefix];
  return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => keyPaths(x, prefix ? `${prefix}.${k}` : k));
}

const REQUIRED = [
  'accent',
  'accentOn',
  'accentAlt',
  'pageBackground',
  'footerBand',
  'headerOverlay',
  'logo',
  ...['1', '2', '3'].flatMap((s) => ['bg', ...STYLE_KEYS].map((k) => `styles.${s}.${k}`)),
  ...STYLE_KEYS.flatMap((k) => [`imageSection.${k}`, `lightImageSection.${k}`]),
  ...[
    'bg',
    'drawerBg',
    'text',
    'hoverText',
    'selected',
    'selectedText',
    'selectedWeight',
    'mobileBarTop',
    'mobileBar',
    'focusBg',
  ].map((k) => `nav.${k}`),
  ...[
    'titleSize',
    'titleLineHeight',
    'headingSize',
    'subheadingSize',
    'bodySize',
    'smallSize',
    'bodyWeight',
    'headingWeight',
    'titleLightWeight',
    'titlePlainWeight',
    'bodyAlign',
    'buttonSize',
    'buttonWeight',
    'buttonHeight',
    'navSize',
  ].map((k) => `type.${k}`),
  ...['contentMaxWidth', 'headerPadTop', 'headerPadBottom', 'headerHeight', 'headerHeightLarge'].map(
    (k) => `layout.${k}`,
  ),
];

const UNSAFE = /[;{}<>\\]|\/\*/;

for (const [name, t] of Object.entries(themes)) {
  const have = new Set(keyPaths(t));
  const missing = REQUIRED.filter((k) => !have.has(k) || get(t, k) === null || get(t, k) === '');
  if (missing.length) fail(`theme "${name}" in src/data/themes.json is missing: ${missing.join(', ')}`);
  for (const k of have) {
    const v = get(t, k);
    if (typeof v === 'string' && UNSAFE.test(v))
      fail(`theme "${name}" value ${k} contains characters that are not allowed: ${v}`);
  }
}

for (const [name, colors] of Object.entries(textColors)) {
  if (!/^[a-z]+$/.test(name)) throw new Error(`src/data/text-colors.json: "${name}" must be lowercase letters only`);
  for (const theme of themeNames)
    if (!colors[theme] || UNSAFE.test(colors[theme]))
      throw new Error(`src/data/text-colors.json: "${name}" needs a color for the ${theme} theme`);
}

function get(obj: unknown, dotted: string): unknown {
  return dotted
    .split('.')
    .reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);
}

export const activeThemeName: string = (site as { activeTheme?: string }).activeTheme ?? '';
if (!themes[activeThemeName])
  fail(
    `activeTheme "${activeThemeName}" in src/data/site.json is not a theme in src/data/themes.json (choose one of: ${themeNames.join(', ')})`,
  );
export const activeTheme: Theme = themes[activeThemeName];

export function getTheme(name: string = activeThemeName): Theme {
  return themes[name] ?? fail(`unknown theme "${name}" (choose one of: ${themeNames.join(', ')})`);
}

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function sectionVars(prefix: string, s: SectionTokens): [string, string][] {
  const out: [string, string][] = [];
  if (s.bg) out.push([`--${prefix}-bg`, s.bg]);
  for (const k of STYLE_KEYS) out.push([`--${prefix}-${kebab(k)}`, s[k]]);
  return out;
}

export function themeVars(t: Theme): [string, string][] {
  const b = t.banner;
  const themeName = themeNames.find((name) => themes[name] === t)!;
  return [
    ['--accent', t.accent],
    ['--accent-on', t.accentOn],
    ['--accent-alt', t.accentAlt],
    ['--page-bg', t.pageBackground],
    ['--footer-bg', t.footerBand],
    ['--header-overlay', t.headerOverlay],
    ...sectionVars('s1', t.styles['1']),
    ...sectionVars('s2', t.styles['2']),
    ...sectionVars('s3', t.styles['3']),
    ...sectionVars('img', t.imageSection),
    ...sectionVars('imgl', t.lightImageSection),
    ...Object.entries(textColors).map(([name, colors]): [string, string] => [`--text-${name}`, colors[themeName]]),
    ['--nav-bg', t.nav.bg],
    ['--nav-drawer-bg', t.nav.drawerBg],
    ['--nav-text', t.nav.text],
    ['--nav-hover-text', t.nav.hoverText],
    ['--nav-text-over-image', t.nav.textOverImage ?? t.nav.text],
    ['--nav-selected', t.nav.selected],
    ['--nav-selected-text', t.nav.selectedText],
    ['--nav-selected-weight', String(t.nav.selectedWeight)],
    ['--nav-focus-bg', t.nav.focusBg],
    ['--mobile-bar-top-bg', t.nav.mobileBarTop],
    ['--mobile-bar-bg', t.nav.mobileBar],
    ['--title-size', t.type.titleSize],
    ['--title-line-height', String(t.type.titleLineHeight)],
    ['--heading-size', t.type.headingSize],
    ['--subheading-size', t.type.subheadingSize],
    ['--body-size', t.type.bodySize],
    ['--small-size', t.type.smallSize],
    ['--body-weight', String(t.type.bodyWeight)],
    ['--heading-weight', String(t.type.headingWeight)],
    ['--title-light-weight', String(t.type.titleLightWeight)],
    ['--title-plain-weight', String(t.type.titlePlainWeight)],
    ['--body-align', t.type.bodyAlign],
    ['--btn-font-size', t.type.buttonSize],
    ['--btn-font-weight', String(t.type.buttonWeight)],
    ['--btn-height', t.type.buttonHeight],
    ['--nav-font-size', t.type.navSize],
    ['--content-max', t.layout.contentMaxWidth],
    ['--header-pad-top', t.layout.headerPadTop],
    ['--header-pad-bottom', t.layout.headerPadBottom],
    ['--header-height', t.layout.headerHeight],
    ['--header-height-large', t.layout.headerHeightLarge],
    ...(t.headerImage ? ([['--header-image', `url("${t.headerImage}")`]] as [string, string][]) : []),
    ...(b
      ? ([
          ['--banner-bg', b.bg],
          ['--banner-text', b.color],
          ['--banner-height', b.height],
          ['--banner-btn-text', b.button.color],
          ['--banner-btn-border', b.button.border],
          ['--banner-btn-bg', b.button.bg],
        ] as [string, string][])
      : []),
  ];
}

export function themeCss(selector: string, t: Theme): string {
  const vars = themeVars(t).map(([k, v]) => `  ${k}: ${v};`);
  const scope = selector === ':root' ? '' : `${selector} `;
  const overlays = Object.entries(t.sectionOverlayOpacity ?? {}).map(
    ([id, o]) => `${scope}[id="${id}"] { --overlay-opacity: ${Number(o)}; }`,
  );
  const images = Object.entries(t.sectionImages ?? {}).map(
    ([id, src]) => `${scope}[id="${id}"] { --section-image: url("${src}"); }`,
  );
  return [`${selector} {`, ...vars, '}', ...overlays, ...images].join('\n');
}
