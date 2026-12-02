export interface SectionBlock {
  type: string;
  row?: number;
  col?: number;
  colClass?: string;
  html?: string;
  label?: string;
  href?: string | null;
  external?: boolean;
  buttonClass?: string;
  src?: string;
  alt?: string;
}

export interface SectionData {
  id: string;
  style: number;
  blocks: SectionBlock[];
}
