// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxTheme.ts
//
// PPTX v3: дизайн-токены create_pptx. Цвета — hex без «#» (формат pptxgenjs).

export const PPTX_THEME_NAMES = [
  'light-corporate',
  'dark-tech',
  'warm-minimal',
  'accent-vivid',
] as const;

export type PptxThemeName = (typeof PPTX_THEME_NAMES)[number];

export interface PptxTypeScale {
  coverTitle: number;
  coverSubtitle: number;
  h1: number;
  h2: number;
  h3: number;
  body: number;
  small: number;
  caption: number;
  metric: number;
}

export interface PptxSpacing {
  pageX: number;
  pageY: number;
  gap: number;
  cardPad: number;
  footerY: number;
}

export interface PptxRadius {
  card: number;
  pill: number;
}

export interface PptxTheme {
  name: PptxThemeName;
  background: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  text: string;
  muted: string;
  primary: string;
  accent: string;
  onPrimary: string;
  titleFont: string;
  bodyFont: string;
  chartColors: string[];
  typeScale: PptxTypeScale;
  spacing: PptxSpacing;
  radius: PptxRadius;
}

export interface PptxBrand {
  primary_color?: string;
  accent_color?: string;
  logo_attachment_id?: string;
  subtitle?: string;
}

const TYPE_SCALE: PptxTypeScale = {
  coverTitle: 40,
  coverSubtitle: 18,
  h1: 28,
  h2: 20,
  h3: 16,
  body: 16,
  small: 12,
  caption: 10,
  metric: 34,
};

const SPACING: PptxSpacing = {
  pageX: 0.65,
  pageY: 0.55,
  gap: 0.25,
  cardPad: 0.3,
  footerY: 7.02,
};

const RADIUS: PptxRadius = {
  card: 0.06,
  pill: 0.5,
};

export const PPTX_THEMES: Record<PptxThemeName, PptxTheme> = {
  'light-corporate': {
    name: 'light-corporate',
    background: 'FFFFFF',
    surface: 'F1F5F9',
    surfaceAlt: 'E2E8F0',
    border: 'CBD5E1',
    text: '1F2937',
    muted: '64748B',
    primary: '1D4ED8',
    accent: '0EA5E9',
    onPrimary: 'FFFFFF',
    titleFont: 'Arial',
    bodyFont: 'Arial',
    chartColors: ['1D4ED8', '0EA5E9', '7C3AED', 'F59E0B', '10B981', '64748B'],
    typeScale: TYPE_SCALE,
    spacing: SPACING,
    radius: RADIUS,
  },
  'dark-tech': {
    name: 'dark-tech',
    background: '0B1020',
    surface: '151B2E',
    surfaceAlt: '1E293B',
    border: '334155',
    text: 'F8FAFC',
    muted: '94A3B8',
    primary: '7C3AED',
    accent: '22D3EE',
    onPrimary: 'FFFFFF',
    titleFont: 'Arial',
    bodyFont: 'Arial',
    chartColors: ['22D3EE', '7C3AED', 'F59E0B', '34D399', 'F472B6', '94A3B8'],
    typeScale: TYPE_SCALE,
    spacing: SPACING,
    radius: RADIUS,
  },
  'warm-minimal': {
    name: 'warm-minimal',
    background: 'FBF7F1',
    surface: 'F1E9DD',
    surfaceAlt: 'E7DCCB',
    border: 'D6C7B2',
    text: '292524',
    muted: '78716C',
    primary: 'C2410C',
    accent: 'D97706',
    onPrimary: 'FFFFFF',
    titleFont: 'Georgia',
    bodyFont: 'Arial',
    chartColors: ['C2410C', 'D97706', '0F766E', '57534E', '84CC16', '78716C'],
    typeScale: TYPE_SCALE,
    spacing: SPACING,
    radius: RADIUS,
  },
  'accent-vivid': {
    name: 'accent-vivid',
    background: 'FFFFFF',
    surface: 'EEF2FF',
    surfaceAlt: 'E0E7FF',
    border: 'C7D2FE',
    text: '1E1B4B',
    muted: '6366F1',
    primary: '4F46E5',
    accent: '06B6D4',
    onPrimary: 'FFFFFF',
    titleFont: 'Arial',
    bodyFont: 'Arial',
    chartColors: ['4F46E5', '06B6D4', 'DB2777', 'F59E0B', '10B981', '6366F1'],
    typeScale: TYPE_SCALE,
    spacing: SPACING,
    radius: RADIUS,
  },
};

export function normalizeHexColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /^[0-9a-fA-F]{6}$/.test(value.trim()) ? value.trim().toUpperCase() : undefined;
}

function contrastText(hex: string): string {
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  return luminance > 165 ? '111827' : 'FFFFFF';
}

export function resolvePptxTheme(name: unknown, brand?: PptxBrand | null): PptxTheme {
  const themeName: PptxThemeName = (PPTX_THEME_NAMES as readonly string[]).includes(String(name))
    ? (name as PptxThemeName)
    : 'light-corporate';
  const base = PPTX_THEMES[themeName];
  const primary = normalizeHexColor(brand?.primary_color);
  const accent = normalizeHexColor(brand?.accent_color);
  if (!primary && !accent) return base;
  const nextPrimary = primary ?? base.primary;
  const nextAccent = accent ?? base.accent;
  const rest = base.chartColors.slice(2);
  return {
    ...base,
    primary: nextPrimary,
    accent: nextAccent,
    onPrimary: primary ? contrastText(nextPrimary) : base.onPrimary,
    chartColors: [nextPrimary, nextAccent, ...rest],
  };
}
