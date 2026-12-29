// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxTheme.ts
//
// Палитры и типографика create_pptx v2. Цвета — hex без «#» (формат pptxgenjs).

export const PPTX_THEME_NAMES = [
  'light-corporate',
  'dark-tech',
  'warm-minimal',
  'accent-vivid',
] as const;

export type PptxThemeName = (typeof PPTX_THEME_NAMES)[number];

export interface PptxTheme {
  name: PptxThemeName;
  background: string;
  surface: string;
  text: string;
  muted: string;
  primary: string;
  accent: string;
  onPrimary: string;
  titleFont: string;
  bodyFont: string;
}

export interface PptxBrand {
  primary_color?: string;
  accent_color?: string;
  logo_attachment_id?: string;
  subtitle?: string;
}

export const PPTX_THEMES: Record<PptxThemeName, PptxTheme> = {
  'light-corporate': {
    name: 'light-corporate',
    background: 'FFFFFF',
    surface: 'F1F5F9',
    text: '1F2937',
    muted: '64748B',
    primary: '1D4ED8',
    accent: '0EA5E9',
    onPrimary: 'FFFFFF',
    titleFont: 'Arial',
    bodyFont: 'Arial',
  },
  'dark-tech': {
    name: 'dark-tech',
    background: '0B1020',
    surface: '151B2E',
    text: 'F8FAFC',
    muted: '94A3B8',
    primary: '7C3AED',
    accent: '22D3EE',
    onPrimary: 'FFFFFF',
    titleFont: 'Arial',
    bodyFont: 'Arial',
  },
  'warm-minimal': {
    name: 'warm-minimal',
    background: 'FBF7F1',
    surface: 'F1E9DD',
    text: '292524',
    muted: '78716C',
    primary: 'C2410C',
    accent: 'D97706',
    onPrimary: 'FFFFFF',
    titleFont: 'Georgia',
    bodyFont: 'Arial',
  },
  'accent-vivid': {
    name: 'accent-vivid',
    background: 'FFFFFF',
    surface: 'EEF2FF',
    text: '1E1B4B',
    muted: '6366F1',
    primary: '4F46E5',
    accent: '06B6D4',
    onPrimary: 'FFFFFF',
    titleFont: 'Arial',
    bodyFont: 'Arial',
  },
};

export function normalizeHexColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /^[0-9a-fA-F]{6}$/.test(value.trim()) ? value.trim().toUpperCase() : undefined;
}

export function resolvePptxTheme(name: unknown, brand?: PptxBrand | null): PptxTheme {
  const themeName: PptxThemeName = (PPTX_THEME_NAMES as readonly string[]).includes(String(name))
    ? (name as PptxThemeName)
    : 'light-corporate';
  const base = PPTX_THEMES[themeName];
  const primary = normalizeHexColor(brand?.primary_color);
  const accent = normalizeHexColor(brand?.accent_color);
  if (!primary && !accent) return base;
  return {
    ...base,
    ...(primary ? { primary } : {}),
    ...(accent ? { accent } : {}),
  };
}
