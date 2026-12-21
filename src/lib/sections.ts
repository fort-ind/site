export interface EmbedData {
  type: 'hosted' | 'iframe' | 'swf' | 'rom' | 'html' | 'link';
  src: string;
  width?: number;
  height?: number;
  core?: string;
  status?: string;
  resolution?: string;
}

export interface IconItem {
  src: string;
  alt?: string;
  href?: string;
  external?: boolean;
}

export const BLOCK_TYPES = ['text', 'collapsible', 'popular', 'news', 'icons', 'image', 'button', 'embed'] as const;

export const CHANGELOG_PARTS = ['version', 'latest', 'older'] as const;

export interface SectionBlock {
  type: (typeof BLOCK_TYPES)[number];
  html?: string;
  body?: string;
  title?: string;
  label?: string;
  href?: string;
  external?: boolean;
  variant?: 'transparent' | 'border';
  width?: 'fit';
  src?: string;
  alt?: string;
  imgStyle?: string;
  carousel?: boolean;
  items?: IconItem[];
  embed?: EmbedData | null;
  aspect?: number;
}

export interface SectionCell {
  span: { lg: number; md: number; sm: number };
  hide?: ('lg' | 'md' | 'sm')[];
  roomy?: boolean;
  blocks: SectionBlock[];
}

export interface SectionRow {
  cells: SectionCell[];
}

export interface SectionData {
  id: string;
  style: number;
  header?: boolean;
  overlay?: boolean;
  bgImage?: string;
  divider?: boolean;
  spotlight?: boolean;
  changelog?: (typeof CHANGELOG_PARTS)[number];
  rows: SectionRow[];
}
