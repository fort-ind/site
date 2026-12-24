import { z } from 'astro/zod';
import site from '../data/site.json';
import textColorsJson from '../data/text-colors.json';
import themesJson from '../data/themes.json';
import { checkData } from './check-data';

const cssValue = z
  .union([z.string().min(1), z.number()])
  .refine((value) => !/[;{}<>\\]|\/\*/.test(String(value)), 'has characters that are not allowed');

function cssValues<K extends string>(...keys: K[]) {
  return Object.fromEntries(keys.map((key) => [key, cssValue])) as Record<K, typeof cssValue>;
}

const sectionColors = z.strictObject(
  cssValues(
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
  ),
);
const plainSection = sectionColors.extend({ bg: cssValue });

const bannerSchema = z.strictObject({
  liveText: z.string().nullable(),
  pages: z.array(z.string()),
  ...cssValues('bg', 'color', 'height'),
  button: z.strictObject({ text: z.string(), href: z.string(), ...cssValues('color', 'border', 'bg') }),
});

const themeSchema = z.strictObject({
  ...cssValues('accent', 'accentOn', 'accentAlt', 'pageBackground', 'footerBand', 'headerOverlay'),
  styles: z.strictObject({ 1: plainSection, 2: plainSection, 3: plainSection }),
  imageSection: sectionColors,
  lightImageSection: sectionColors,
  nav: z.strictObject({
    ...cssValues('bg', 'drawerBg', 'text', 'hoverText'),
    ...cssValues('selected', 'selectedText', 'selectedWeight', 'mobileBarTop', 'mobileBar', 'focusBg'),
    textOverImage: cssValue.nullable(),
  }),
  type: z.strictObject({
    ...cssValues('titleSize', 'titleLineHeight', 'titleLightWeight', 'titlePlainWeight'),
    ...cssValues('headingSize', 'headingWeight', 'subheadingSize'),
    ...cssValues('bodySize', 'bodyWeight', 'bodyAlign', 'smallSize'),
    ...cssValues('buttonSize', 'buttonWeight', 'buttonHeight', 'navSize'),
  }),
  layout: z.strictObject(
    cssValues('contentMaxWidth', 'headerPadTop', 'headerPadBottom', 'headerHeight', 'headerHeightLarge'),
  ),
  headerImage: cssValue.nullable(),
  headers: z.record(z.string(), z.strictObject({ image: cssValue.optional(), darken: z.number().optional() })),
  bannerText: z.string().nullable(),
  banner: bannerSchema.nullable(),
  favicons: z.record(z.string(), z.string()),
  appleTouchIcon: z.string().nullable(),
  logo: z.string().min(1),
  capturedAt: z.string().optional(),
});

export type Theme = z.infer<typeof themeSchema>;

export const themes: Record<string, Theme> = checkData(
  'src/data/themes.json',
  z.record(z.string(), themeSchema),
  themesJson,
);
export const themeNames = Object.keys(themes);
export const activeThemeName = site.activeTheme;

const textColors = checkData(
  'src/data/text-colors.json',
  z.record(
    z.string().regex(/^[a-z]+$/, 'color names must be lowercase letters only'),
    z.strictObject(cssValues(...themeNames)),
  ),
  textColorsJson,
);

export function getTheme(name = activeThemeName): Theme {
  if (themes[name]) return themes[name];
  throw new Error(`there is no theme "${name}" in src/data/themes.json (choose one of: ${themeNames.join(', ')})`);
}

type CssVar = [name: string, value: string];

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function cssVars(prefix: string, values: object): CssVar[] {
  return Object.entries(values)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => [`--${prefix}${kebab(key)}`, String(value)]);
}

export function themeVars(theme: Theme): CssVar[] {
  const { accent, accentOn, accentAlt, pageBackground, footerBand, headerOverlay, headerImage, banner } = theme;
  const name = themeNames.find((n) => themes[n] === theme)!;
  const colors = Object.fromEntries(Object.entries(textColors).map(([color, perTheme]) => [color, perTheme[name]]));
  return [
    ...cssVars('', { accent, accentOn, accentAlt, pageBackground, footerBand, headerOverlay }),
    ...cssVars('', { headerImage: headerImage && `url('${headerImage}')` }),
    ...cssVars('text-', colors),
    ...cssVars('nav-', theme.nav),
    ...cssVars('', theme.type),
    ...cssVars('', theme.layout),
    ...(banner ? cssVars('banner-', { bg: banner.bg, color: banner.color, height: banner.height }) : []),
    ...(banner
      ? cssVars('banner-button-', { color: banner.button.color, border: banner.button.border, bg: banner.button.bg })
      : []),
  ];
}

export function sectionVars(theme: Theme): Record<string, CssVar[]> {
  const { styles, imageSection, lightImageSection } = theme;
  return {
    'style-1': cssVars('sec-', styles[1]),
    'style-2': cssVars('sec-', styles[2]),
    'style-3': cssVars('sec-', styles[3]),
    'style-image': cssVars('sec-', { bg: 'transparent', ...imageSection }),
    'style-image-light': cssVars('sec-', { bg: 'transparent', ...lightImageSection }),
  };
}

function rule(selector: string, vars: CssVar[]): string {
  return [`${selector} {`, ...vars.map(([name, value]) => `  ${name}: ${value};`), '}'].join('\n');
}

export function themeCss(selector: string, theme: Theme): string {
  const inside = (target: string) => (selector === ':root' ? target : `${selector} ${target}`);
  const sections = sectionVars(theme);
  const headers = Object.entries(theme.headers).map(([id, { image, darken }]) =>
    rule(inside(`#${id}`), [
      ...cssVars('', image === undefined ? {} : { sectionImage: `url('${image}')` }),
      ...cssVars('', darken === undefined ? {} : { darken }),
    ]),
  );
  return [
    rule(selector, [...themeVars(theme), ...sections['style-1']]),
    ...Object.entries(sections).map(([name, vars]) => rule(inside(`.${name}`), vars)),
    ...headers,
  ].join('\n');
}
