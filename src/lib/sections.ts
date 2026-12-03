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
  href?: string | null;
  external?: boolean;
}

export const BLOCK_TYPES = ['text', 'collapsible', 'popular', 'icons', 'image', 'button', 'embed'] as const;

export interface SectionBlock {
  type: (typeof BLOCK_TYPES)[number];
  row?: number;
  col?: number;
  cols?: number;
  colClass?: string;
  boxClass?: string;
  html?: string;
  body?: string;
  title?: string;
  label?: string;
  href?: string | null;
  external?: boolean;
  buttonClass?: string;
  src?: string;
  alt?: string;
  imgStyle?: string;
  carousel?: boolean;
  items?: IconItem[];
  embed?: EmbedData | null;
  aspect?: number;
}

export interface SectionData {
  id: string;
  style: number;
  bg?: string;
  header?: boolean;
  overlay?: boolean;
  bgImage?: string;
  classes?: string[];
  blocks: SectionBlock[];
}
