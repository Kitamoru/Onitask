// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxBuilder.ts
//
// ONIT-67 / PPTX v3: чистая сборка презентации через slide masters,
// дизайн-токены и семантические пресеты. Библиотека передаётся снаружи:
// Edge — pptxgenjs@4.0.1 (esm.sh), тесты — npm-пакет той же версии.

import { resolvePptxTheme, type PptxBrand, type PptxTheme, type PptxThemeName } from './pptxTheme.ts';
import {
  PPTX_BOXES,
  PPTX_LAYOUT_NAMES,
  PPTX_SLIDE,
  MAX_PPTX_METRICS,
  MAX_PPTX_STEPS,
  contentArea,
  fitContainBox,
  fitFontSize,
  readDataUriDimensions,
  type Box,
  type PptxLayoutName,
} from './pptxLayouts.ts';
import { PPTX_MASTERS, definePptxMasters } from './pptxMasters.ts';
import { resolvePptxIcon, type PptxIconName } from './pptxIcons.ts';

export type PptxSlideLayout = PptxLayoutName;

export interface PptxBullet {
  text: string;
  level?: number;
}

export interface PptxColumn {
  heading: string;
  bullets?: string[];
  icon?: PptxIconName;
}

export interface PptxMetric {
  label: string;
  value: string;
  hint?: string;
  icon?: PptxIconName;
}

export interface PptxStep {
  title: string;
  text?: string;
}

export interface PptxImageRef {
  attachment_id?: string;
  url?: string;
  alt?: string;
  caption?: string;
  fit?: 'cover' | 'contain';
}

export interface PptxTable {
  headers: string[];
  rows: Array<Array<string | number>>;
  caption?: string;
}

export interface PptxChartSeries {
  name: string;
  values: number[];
}

export interface PptxChart {
  type: 'bar' | 'line' | 'pie' | 'doughnut';
  title?: string;
  labels: string[];
  series: PptxChartSeries[];
}

export interface PptxCover {
  image?: PptxImageRef;
}

export interface CreatePptxSlide {
  layout?: PptxSlideLayout;
  heading?: string;
  subheading?: string;
  bullets?: Array<string | PptxBullet>;
  columns?: PptxColumn[];
  metrics?: PptxMetric[];
  steps?: PptxStep[];
  image?: PptxImageRef;
  table?: PptxTable;
  chart?: PptxChart;
  notes?: string;
}

export interface CreatePptxInput {
  title: string;
  subtitle?: string;
  filename: string;
  theme?: PptxThemeName;
  brand?: PptxBrand;
  cover?: PptxCover;
  slides: CreatePptxSlide[];
}

/** Данные изображений, разрешённые инструментом до рендера (data URI). */
export interface PptxResolvedImages {
  logoDataUri?: string;
  /** Индекс слайда → data URI изображения. */
  slideImages?: Record<number, string>;
  coverImageDataUri?: string;
}

export type BuildPptxInput = CreatePptxInput & PptxResolvedImages;

export interface PptxLib {
  new (): any;
}

interface TextStyle {
  fontFace: string;
  color: string;
  bold?: boolean;
  italic?: boolean;
  align?: string;
  valign?: string;
}

function bulletList(bullets: unknown): PptxBullet[] {
  if (!Array.isArray(bullets)) return [];
  const out: PptxBullet[] = [];
  for (const entry of bullets) {
    if (typeof entry === 'string') {
      if (entry.trim()) out.push({ text: entry.trim(), level: 0 });
    } else if (entry && typeof entry === 'object') {
      const text = String((entry as PptxBullet).text ?? '').trim();
      const levelRaw = Number((entry as PptxBullet).level ?? 0);
      const level = Number.isFinite(levelRaw) ? Math.max(0, Math.min(2, Math.trunc(levelRaw))) : 0;
      if (text) out.push({ text, level });
    }
  }
  return out;
}

function addSlide(pptx: any, masterName: string, theme: PptxTheme) {
  const slide = pptx.addSlide({ masterName });
  slide.background = { color: theme.background };
  return slide;
}

function addAccentBar(slide: any, x: number, y: number, w: number, h: number, color: string) {
  slide.addShape('rect', {
    x,
    y,
    w,
    h,
    fill: { color },
    line: { color, transparency: 100 },
  });
}

function addIconTile(slide: any, theme: PptxTheme, dataUri: string, box: Box, color: string) {
  slide.addShape('roundRect', {
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    rectRadius: 0.18,
    fill: { color },
    line: { color, transparency: 100 },
  });
  const inset = Math.max(0.06, box.w * 0.2);
  slide.addImage({
    data: dataUri,
    x: box.x + inset,
    y: box.y + inset,
    w: box.w - inset * 2,
    h: box.h - inset * 2,
  });
}

function addCard(
  slide: any,
  theme: PptxTheme,
  box: Box,
  options: { fill?: string; line?: string } = {},
) {
  slide.addShape('roundRect', {
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    rectRadius: theme.radius.card,
    fill: { color: options.fill ?? theme.surfaceAlt },
    line: { color: options.line ?? theme.border, width: 0.75 },
  });
}

function addPlaceholderText(
  slide: any,
  placeholder: string,
  text: string,
  box: Box,
  style: TextStyle & { fontSize: number },
) {
  slide.addText(text, {
    placeholder,
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    fontFace: style.fontFace,
    fontSize: style.fontSize,
    color: style.color,
    ...(style.bold ? { bold: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.align ? { align: style.align } : {}),
    ...(style.valign ? { valign: style.valign } : {}),
    margin: 0,
    fit: 'shrink',
  });
}

function addFittedPlaceholder(
  slide: any,
  placeholder: string,
  text: string,
  box: Box,
  style: TextStyle,
  candidates: number[],
) {
  const fit = fitFontSize({ texts: [text], box, candidates });
  addPlaceholderText(slide, placeholder, text, box, { ...style, fontSize: fit.fontSize });
}

function addFittedText(
  slide: any,
  text: string,
  box: Box,
  style: TextStyle,
  candidates: number[],
  options: { charFactor?: number; valign?: string } = {},
) {
  const fit = fitFontSize({
    texts: [text],
    box,
    candidates,
    ...(options.charFactor !== undefined ? { charFactor: options.charFactor } : {}),
  });
  slide.addText(text, {
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    fontFace: style.fontFace,
    fontSize: fit.fontSize,
    color: style.color,
    ...(style.bold ? { bold: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.align ? { align: style.align } : {}),
    valign: options.valign ?? style.valign ?? 'top',
    margin: 0,
    fit: 'shrink',
  });
}

function addContentHeader(
  slide: any,
  theme: PptxTheme,
  heading?: string,
  subheading?: string,
): number {
  if (heading) {
    addFittedPlaceholder(
      slide,
      'title',
      heading,
      PPTX_BOXES.title,
      { fontFace: theme.titleFont, color: theme.text, bold: true, valign: 'top' },
      [theme.typeScale.h1, 26, 24, 22, 20, 18],
    );
  }
  if (subheading) {
    addFittedPlaceholder(
      slide,
      'subtitle',
      subheading,
      PPTX_BOXES.subtitle,
      { fontFace: theme.bodyFont, color: theme.muted, valign: 'top' },
      [15, 14, 13, 12],
    );
  }
  return subheading ? 1.93 : heading ? 1.72 : 1.45;
}

function addBulletList(
  slide: any,
  theme: PptxTheme,
  entries: PptxBullet[],
  box: Box,
  options: { candidates?: number[]; color?: string } = {},
) {
  if (entries.length === 0) return;
  const texts = entries.map((entry) => entry.text);
  const candidates = options.candidates ?? [17, 16, 15, 14, 13, 12, 11];
  const fit = fitFontSize({ texts, box, candidates, bullet: true, indentIn: 0.24 });
  const runs = entries.map((entry) => ({
    text: entry.text,
    options: {
      bullet: true,
      indentLevel: entry.level ?? 0,
      breakLine: true,
    },
  }));
  slide.addText(runs, {
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    fontFace: theme.bodyFont,
    fontSize: fit.fontSize,
    color: options.color ?? theme.text,
    valign: 'top',
    margin: 0,
    paraSpaceAfter: fit.fontSize >= 15 ? 8 : 6,
    fit: 'shrink',
  });
}

function addImageFitted(
  slide: any,
  dataUri: string,
  box: Box,
  fit: 'cover' | 'contain',
  alt?: string,
) {
  const dims = readDataUriDimensions(dataUri);
  if (fit === 'contain' && dims) {
    const fitted = fitContainBox(box, dims);
    slide.addImage({
      data: dataUri,
      x: fitted.x,
      y: fitted.y,
      w: fitted.w,
      h: fitted.h,
      altText: alt ?? '',
    });
    return;
  }
  if (dims) {
    slide.addImage({
      data: dataUri,
      x: box.x,
      y: box.y,
      w: dims.w,
      h: dims.h,
      sizing: { type: 'cover', w: box.w, h: box.h },
      altText: alt ?? '',
    });
    return;
  }
  slide.addImage({ data: dataUri, x: box.x, y: box.y, w: box.w, h: box.h, altText: alt ?? '' });
}

function buildCover(pptx: any, input: BuildPptxInput, theme: PptxTheme) {
  const slide = addSlide(pptx, PPTX_MASTERS.COVER, theme);
  const hasImage = Boolean(input.coverImageDataUri);
  if (hasImage) {
    addImageFitted(
      slide,
      String(input.coverImageDataUri),
      { x: 0, y: 0, w: PPTX_SLIDE.w, h: PPTX_SLIDE.h },
      'cover',
    );
    slide.addShape('rect', {
      x: 0,
      y: 0,
      w: PPTX_SLIDE.w,
      h: PPTX_SLIDE.h,
      fill: { color: '0B1020', transparency: 25 },
      line: { color: '0B1020', transparency: 100 },
    });
    addAccentBar(slide, 0.75, 1.5, 0.95, 0.14, theme.accent);
    if (input.logoDataUri) {
      addImageFitted(slide, input.logoDataUri, PPTX_BOXES.logoCover, 'contain');
    }
  }
  if (!hasImage) {
    slide.addShape('ellipse', {
      x: 10.0,
      y: 1.2,
      w: 2.55,
      h: 2.55,
      fill: { color: theme.accent, transparency: 82 },
      line: { color: theme.accent, transparency: 100 },
    });
    slide.addShape('ellipse', {
      x: 11.2,
      y: 4.75,
      w: 1.25,
      h: 1.25,
      fill: { color: theme.primary, transparency: 86 },
      line: { color: theme.primary, transparency: 100 },
    });
  }
  const titleColor = hasImage ? 'FFFFFF' : theme.text;
  const subtitleColor = hasImage ? 'E2E8F0' : theme.muted;
  addFittedPlaceholder(
    slide,
    'coverTitle',
    input.title,
    PPTX_BOXES.coverTitle,
    { fontFace: theme.titleFont, color: titleColor, bold: true, align: 'left', valign: 'top' },
    [theme.typeScale.coverTitle, 36, 32, 28, 24, 22],
  );
  if (input.subtitle) {
    addFittedPlaceholder(
      slide,
      'coverSubtitle',
      input.subtitle,
      PPTX_BOXES.coverSubtitle,
      { fontFace: theme.bodyFont, color: subtitleColor, align: 'left', valign: 'top' },
      [theme.typeScale.coverSubtitle, 17, 16, 15, 14],
    );
  }
  if (hasImage) {
    slide.addText('Onitask', {
      x: 0.75,
      y: 6.85,
      w: 4.0,
      h: 0.3,
      fontFace: theme.bodyFont,
      fontSize: 10,
      color: 'E2E8F0',
      margin: 0,
    });
  }
}

function buildSection(pptx: any, slideDef: CreatePptxSlide, theme: PptxTheme, index: number) {
  const slide = addSlide(pptx, PPTX_MASTERS.SECTION, theme);
  slide.addText(String(index + 2).padStart(2, '0'), {
    x: 0.65,
    y: 0.95,
    w: 4.0,
    h: 1.15,
    fontFace: theme.titleFont,
    fontSize: 54,
    bold: true,
    color: theme.accent,
    margin: 0,
  });
  addFittedPlaceholder(
    slide,
    'sectionTitle',
    slideDef.heading ?? '',
    PPTX_BOXES.sectionTitle,
    { fontFace: theme.titleFont, color: theme.text, bold: true, valign: 'top' },
    [36, 32, 28, 24, 20],
  );
  if (slideDef.subheading) {
    addFittedPlaceholder(
      slide,
      'sectionSubtitle',
      slideDef.subheading,
      PPTX_BOXES.sectionSubtitle,
      { fontFace: theme.bodyFont, color: theme.muted, valign: 'top' },
      [18, 17, 16, 15, 14],
    );
  }
  return slide;
}

function buildClosing(pptx: any, slideDef: CreatePptxSlide, theme: PptxTheme) {
  const bullets = bulletList(slideDef.bullets);
  if (bullets.length > 0) {
    const contentSlide = addSlide(pptx, PPTX_MASTERS.CONTENT, theme);
    const top = addContentHeader(contentSlide, theme, slideDef.heading ?? 'Вывод', slideDef.subheading);
    addBulletList(contentSlide, theme, bullets, contentArea(top), {
      candidates: [20, 19, 18, 17, 16, 15, 14, 13, 12, 11],
    });
    return contentSlide;
  }
  const slide = addSlide(pptx, PPTX_MASTERS.CLOSING, theme);
  addFittedPlaceholder(
    slide,
    'closingTitle',
    slideDef.heading ?? 'Спасибо за внимание',
    PPTX_BOXES.closingTitle,
    { fontFace: theme.titleFont, color: theme.text, bold: true, align: 'center', valign: 'middle' },
    [38, 34, 30, 26, 22],
  );
  if (slideDef.subheading) {
    addFittedPlaceholder(
      slide,
      'closingSubtitle',
      slideDef.subheading,
      PPTX_BOXES.closingSubtitle,
      { fontFace: theme.bodyFont, color: theme.muted, align: 'center', valign: 'top' },
      [18, 17, 16, 15, 14],
    );
  }
  return slide;
}

function buildQuote(pptx: any, slideDef: CreatePptxSlide, theme: PptxTheme) {
  const slide = addSlide(pptx, PPTX_MASTERS.QUOTE, theme);
  addFittedPlaceholder(
    slide,
    'quoteText',
    slideDef.heading ?? '',
    PPTX_BOXES.quoteText,
    { fontFace: theme.titleFont, color: theme.text, italic: true, valign: 'middle' },
    [28, 26, 24, 22, 20, 18],
  );
  if (slideDef.subheading) {
    addFittedPlaceholder(
      slide,
      'quoteAuthor',
      slideDef.subheading,
      PPTX_BOXES.quoteAuthor,
      { fontFace: theme.bodyFont, color: theme.muted, valign: 'top' },
      [16, 15, 14, 13],
    );
  }
  return slide;
}

function buildTitleContent(pptx: any, slideDef: CreatePptxSlide, theme: PptxTheme) {
  const slide = addSlide(pptx, PPTX_MASTERS.CONTENT, theme);
  const top = addContentHeader(slide, theme, slideDef.heading, slideDef.subheading);
  const bullets = bulletList(slideDef.bullets);
  if (bullets.length > 0) {
    addBulletList(slide, theme, bullets, contentArea(top));
  }
  return slide;
}

function buildTwoColumn(
  pptx: any,
  slideDef: CreatePptxSlide,
  theme: PptxTheme,
  isComparison: boolean,
) {
  const slide = addSlide(pptx, PPTX_MASTERS.TWO_COLUMN, theme);
  const top = addContentHeader(slide, theme, slideDef.heading, slideDef.subheading);
  const columns = Array.isArray(slideDef.columns) ? slideDef.columns.slice(0, 2) : [];
  if (columns.length === 0) {
    addBulletList(slide, theme, bulletList(slideDef.bullets), contentArea(top));
    return slide;
  }
  const pageX = theme.spacing.pageX;
  const totalW = PPTX_SLIDE.w - pageX * 2;
  const gap = theme.spacing.gap;
  const cardW = columns.length === 1 ? totalW : (totalW - gap) / 2;
  const cardTop = top + 0.05;
  const cardH = Math.max(1.8, 6.7 - cardTop);
  const pad = theme.spacing.cardPad;
  const defaultIcons: PptxIconName[] = ['check', 'scale'];
  columns.forEach((column, idx) => {
    const x = pageX + idx * (cardW + gap);
    const accent = isComparison && idx === 1 ? theme.accent : idx === 0 ? theme.primary : theme.accent;
    addCard(slide, theme, { x, y: cardTop, w: cardW, h: cardH });
    let headingX = x + pad;
    let headingW = cardW - pad * 2;
    if (isComparison) {
      addIconTile(
        slide,
        theme,
        resolvePptxIcon(column.icon, defaultIcons[idx % defaultIcons.length]),
        { x: x + pad, y: cardTop + 0.34, w: 0.46, h: 0.46 },
        accent,
      );
      headingX = x + pad + 0.6;
      headingW = cardW - pad * 2 - 0.6;
    } else {
      addAccentBar(slide, x + pad, cardTop + 0.28, 0.6, 0.1, accent);
    }
    addFittedText(
      slide,
      column.heading,
      { x: headingX, y: cardTop + 0.38, w: headingW, h: 0.7 },
      { fontFace: theme.titleFont, color: accent, bold: true, valign: 'top' },
      [19, 18, 17, 16, 15, 14, 13],
    );
    const bullets = bulletList(column.bullets);
    if (bullets.length > 0) {
      addBulletList(
        slide,
        theme,
        bullets,
        { x: x + pad, y: cardTop + 1.32, w: cardW - pad * 2, h: cardH - 1.55 },
        { candidates: [16, 15, 14, 13, 12, 11, 10] },
      );
    }
  });
  return slide;
}

function buildKpi(pptx: any, slideDef: CreatePptxSlide, theme: PptxTheme) {
  const slide = addSlide(pptx, PPTX_MASTERS.METRIC, theme);
  const top = addContentHeader(slide, theme, slideDef.heading, slideDef.subheading);
  const metrics = Array.isArray(slideDef.metrics) ? slideDef.metrics.slice(0, MAX_PPTX_METRICS) : [];
  if (metrics.length === 0) return slide;
  const pageX = theme.spacing.pageX;
  const totalW = PPTX_SLIDE.w - pageX * 2;
  const gap = theme.spacing.gap;
  const n = metrics.length;
  const cardW = (totalW - gap * (n - 1)) / n;
  const cardTop = top + 0.08;
  const cardH = Math.max(2.8, Math.min(4.9, 6.65 - cardTop));
  const pad = theme.spacing.cardPad;
  const defaultIcons: PptxIconName[] = ['trend', 'card', 'star', 'calendar'];
  metrics.forEach((metric, idx) => {
    const x = pageX + idx * (cardW + gap);
    const innerW = cardW - pad * 2;
    const accent = idx % 2 === 0 ? theme.primary : theme.accent;
    addCard(slide, theme, { x, y: cardTop, w: cardW, h: cardH });
    addIconTile(
      slide,
      theme,
      resolvePptxIcon(metric.icon, defaultIcons[idx % defaultIcons.length]),
      { x: x + pad, y: cardTop + 0.28, w: 0.5, h: 0.5 },
      accent,
    );
    addFittedText(
      slide,
      String(metric.value ?? ''),
      { x: x + pad, y: cardTop + 0.92, w: innerW, h: 1.0 },
      { fontFace: theme.titleFont, color: accent, bold: true, valign: 'middle' },
      [theme.typeScale.metric, 30, 26, 22, 18],
      { charFactor: 0.58, valign: 'middle' },
    );
    addFittedText(
      slide,
      String(metric.label ?? ''),
      { x: x + pad, y: cardTop + 2.02, w: innerW, h: 0.85 },
      { fontFace: theme.titleFont, color: theme.text, bold: true, valign: 'top' },
      [16, 15, 14, 13, 12],
    );
    if (metric.hint) {
      addFittedText(
        slide,
        String(metric.hint),
        { x: x + pad, y: cardTop + 2.9, w: innerW, h: Math.max(0.74, cardH - 3.15) },
        { fontFace: theme.bodyFont, color: theme.text, valign: 'top' },
        [12, 11, 10],
      );
    }
  });
  return slide;
}

function buildProcess(pptx: any, slideDef: CreatePptxSlide, theme: PptxTheme) {
  const slide = addSlide(pptx, PPTX_MASTERS.PROCESS, theme);
  const top = addContentHeader(slide, theme, slideDef.heading, slideDef.subheading);
  const steps = Array.isArray(slideDef.steps) ? slideDef.steps.slice(0, MAX_PPTX_STEPS) : [];
  if (steps.length === 0) return slide;
  const pageX = theme.spacing.pageX;
  const totalW = PPTX_SLIDE.w - pageX * 2;
  const gap = theme.spacing.gap;
  const n = steps.length;
  const narrow = n >= 5;
  const cardW = (totalW - gap * (n - 1)) / n;
  const cardTop = top + 0.12;
  const cardH = Math.max(2.8, Math.min(4.4, 6.55 - cardTop));
  const pad = Math.min(theme.spacing.cardPad, Math.max(0.18, cardW * 0.1));
  if (n > 1) {
    slide.addShape('line', {
      x: pageX + cardW / 2,
      y: cardTop + 0.62,
      w: totalW - cardW,
      h: 0,
      line: { color: theme.border, width: 1.5 },
    });
  }
  steps.forEach((step, idx) => {
    const x = pageX + idx * (cardW + gap);
    const innerW = cardW - pad * 2;
    const accent = idx % 2 === 0 ? theme.primary : theme.accent;
    addCard(slide, theme, { x, y: cardTop, w: cardW, h: cardH });
    slide.addShape('ellipse', {
      x: x + pad,
      y: cardTop + 0.3,
      w: 0.55,
      h: 0.55,
      fill: { color: accent },
      line: { color: accent, transparency: 100 },
    });
    slide.addText(String(idx + 1), {
      x: x + pad,
      y: cardTop + 0.3,
      w: 0.55,
      h: 0.55,
      fontFace: theme.titleFont,
      fontSize: 16,
      bold: true,
      color: theme.onPrimary,
      align: 'center',
      valign: 'middle',
      margin: 0,
    });
    addFittedText(
      slide,
      String(step.title ?? ''),
      { x: x + pad, y: cardTop + 1.02, w: innerW, h: 0.9 },
      { fontFace: theme.titleFont, color: theme.text, bold: true, valign: 'top' },
      narrow ? [15, 14, 13, 12, 11] : [18, 17, 16, 15, 14, 13],
      { charFactor: 0.62 },
    );
    if (step.text) {
      addFittedText(
        slide,
        String(step.text),
        { x: x + pad, y: cardTop + 1.95, w: innerW, h: Math.max(0.8, cardH - 2.2) },
        { fontFace: theme.bodyFont, color: theme.text, valign: 'top' },
        narrow ? [13, 12, 11, 10, 9.5] : [15, 14, 13, 12, 11, 10],
        { charFactor: 0.6 },
      );
    }
  });
  return slide;
}

function buildTable(pptx: any, slideDef: CreatePptxSlide, theme: PptxTheme) {
  const slide = addSlide(pptx, PPTX_MASTERS.TABLE, theme);
  const top = addContentHeader(slide, theme, slideDef.heading, slideDef.subheading);
  const table = slideDef.table;
  if (!table) return slide;
  const pageX = theme.spacing.pageX;
  const totalW = PPTX_SLIDE.w - pageX * 2;
  const columns = Math.max(1, table.headers.length || table.rows[0]?.length || 1);
  const rowsCount = table.rows.length;
  let fontSize = 11;
  if (rowsCount >= 13 || columns >= 8) fontSize = 8.5;
  else if (rowsCount >= 10 || columns >= 7) fontSize = 9;
  else if (rowsCount >= 7 || columns >= 5) fontSize = 10;
  const rightCols = new Set<number>();
  for (let c = 0; c < columns; c += 1) {
    const values = table.rows.map((row) => row[c]);
    const nonEmpty = values.filter((v) => v !== '' && v !== null && v !== undefined);
    if (
      nonEmpty.length > 0 &&
      nonEmpty.every(
        (v) => typeof v === 'number' || /^[-+0-9\s.,%₽$€()]+$/.test(String(v)),
      )
    ) {
      rightCols.add(c);
    }
  }
  const headerCells = table.headers.map((header) => ({
    text: header,
    options: {
      bold: true,
      color: theme.onPrimary,
      fill: { color: theme.primary },
      fontSize,
      fontFace: theme.bodyFont,
      valign: 'middle',
      align: 'left',
      margin: 3,
    },
  }));
  const bodyRows = table.rows.map((row, rowIndex) =>
    row.map((cell, cellIndex) => ({
      text: String(cell ?? ''),
      options: {
        color: theme.text,
        fill: { color: rowIndex % 2 === 0 ? theme.background : theme.surface },
        fontSize,
        fontFace: theme.bodyFont,
        valign: 'middle',
        align: rightCols.has(cellIndex) ? 'right' : 'left',
        margin: 3,
      },
    })),
  );
  const rows = table.headers.length > 0 ? [headerCells, ...bodyRows] : bodyRows;
  if (rows.length > 0) {
    slide.addTable(rows, {
      x: pageX,
      y: top,
      w: totalW,
      colW: Array.from({ length: columns }, () => totalW / columns),
      border: { type: 'solid', color: theme.border, pt: 0.75 },
      autoPage: false,
      fontFace: theme.bodyFont,
    });
  }
  if (table.caption) {
    const rowH = Math.max(0.26, (fontSize / 72) * 1.7 + 0.1);
    const estimatedH = rows.length * rowH;
    const captionY = Math.min(6.55, top + estimatedH + 0.08);
    addFittedText(
      slide,
      table.caption,
      { x: pageX, y: captionY, w: totalW, h: 0.32 },
      { fontFace: theme.bodyFont, color: theme.muted, valign: 'top' },
      [11, 10, 9],
    );
  }
  return slide;
}

function formatAxisValue(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1000000) return (value / 1000000).toFixed(1).replace('.0', '') + 'M';
  if (abs >= 1000) return (value / 1000).toFixed(abs >= 10000 ? 0 : 1).replace('.0', '') + 'k';
  return String(Math.round(value));
}

function buildBarChartShapes(slide: any, theme: PptxTheme, chart: PptxChart, box: Box) {
  addCard(slide, theme, box, { fill: theme.surface, line: theme.border });
  const pad = 0.3;
  let topY = box.y + pad;
  if (chart.title) {
    addFittedText(
      slide,
      chart.title,
      { x: box.x + pad, y: topY, w: box.w - pad * 2, h: 0.36 },
      { fontFace: theme.titleFont, color: theme.text, bold: true, align: 'center', valign: 'top' },
      [15, 14, 13, 12],
    );
    topY += 0.44;
  }
  const multi = chart.series.length > 1;
  const legendH = multi ? 0.36 : 0.1;
  const labelH = 0.3;
  const yLabelW = 0.55;
  const plotX = box.x + pad + yLabelW;
  const plotW = Math.max(1.0, box.w - pad * 2 - yLabelW);
  const plotY = topY + 0.18;
  const plotH = Math.max(0.8, box.y + box.h - pad - legendH - labelH - plotY);
  const allValues: number[] = [];
  for (const s of chart.series) for (const v of s.values) if (Number.isFinite(v)) allValues.push(v);
  const maxRaw = Math.max(...allValues, 0);
  const maxV = maxRaw > 0 ? maxRaw * 1.15 : 1;
  const ticks = 4;
  for (let t = 0; t <= ticks; t += 1) {
    const y = plotY + plotH * (1 - t / ticks);
    if (t > 0) {
      slide.addShape('line', {
        x: plotX,
        y,
        w: plotW,
        h: 0,
        line: { color: theme.border, width: 0.5, transparency: 60 },
      });
    }
    slide.addText(formatAxisValue(maxV * (t / ticks)), {
      x: box.x + pad,
      y: y - 0.12,
      w: yLabelW - 0.08,
      h: 0.24,
      fontFace: theme.bodyFont,
      fontSize: 8.5,
      color: theme.muted,
      align: 'right',
      margin: 0,
    });
  }
  slide.addShape('line', {
    x: plotX,
    y: plotY + plotH,
    w: plotW,
    h: 0,
    line: { color: theme.border, width: 1 },
  });
  const labels = chart.labels;
  const groupW = plotW / Math.max(1, labels.length);
  const innerGap = groupW * 0.16;
  const barAreaW = Math.max(0.05, groupW - innerGap * 2);
  const seriesCount = Math.max(1, chart.series.length);
  const barGap = seriesCount > 1 ? barAreaW * 0.08 : 0;
  const barW = Math.max(0.02, (barAreaW - barGap * (seriesCount - 1)) / seriesCount);
  const showValues = labels.length * seriesCount <= 24;
  labels.forEach((label, i) => {
    chart.series.forEach((series, j) => {
      const raw = Number(series.values[i] ?? 0);
      const val = Number.isFinite(raw) ? Math.max(0, raw) : 0;
      const h = Math.max(0.02, (val / maxV) * plotH);
      const x = plotX + i * groupW + innerGap + j * (barW + barGap);
      const y = plotY + plotH - h;
      const color = theme.chartColors[j % theme.chartColors.length];
      slide.addShape('rect', {
        x,
        y,
        w: barW,
        h,
        fill: { color },
        line: { color, transparency: 100 },
      });
      if (showValues) {
        slide.addText(String(val), {
          x: x - 0.06,
          y: y - 0.22,
          w: barW + 0.12,
          h: 0.2,
          fontFace: theme.bodyFont,
          fontSize: 8,
          color: theme.text,
          align: 'center',
          margin: 0,
        });
      }
    });
    addFittedText(
      slide,
      label,
      { x: plotX + i * groupW, y: plotY + plotH + 0.06, w: groupW, h: labelH - 0.06 },
      { fontFace: theme.bodyFont, color: theme.text, align: 'center', valign: 'top' },
      [10, 9, 8, 7.5],
    );
  });
  if (multi) {
    const legendY = box.y + box.h - pad - 0.22;
    const itemW = Math.max(0.9, Math.min(2.0, plotW / seriesCount));
    const legendW = itemW * seriesCount;
    let lx = box.x + Math.max(pad, (box.w - legendW) / 2);
    chart.series.forEach((series, j) => {
      const color = theme.chartColors[j % theme.chartColors.length];
      slide.addShape('rect', {
        x: lx,
        y: legendY + 0.07,
        w: 0.12,
        h: 0.12,
        fill: { color },
        line: { color, transparency: 100 },
      });
      addFittedText(
        slide,
        series.name,
        { x: lx + 0.17, y: legendY - 0.02, w: itemW - 0.22, h: 0.28 },
        { fontFace: theme.bodyFont, color: theme.text, valign: 'middle' },
        [10, 9, 8.5, 8],
      );
      lx += itemW;
    });
  }
}

function buildChart(pptx: any, slideDef: CreatePptxSlide, theme: PptxTheme) {
  const slide = addSlide(pptx, PPTX_MASTERS.CHART, theme);
  const top = addContentHeader(slide, theme, slideDef.heading, slideDef.subheading);
  const chart = slideDef.chart;
  if (!chart) return slide;
  const pageX = theme.spacing.pageX;
  const totalW = PPTX_SLIDE.w - pageX * 2;
  if (chart.type === 'bar') {
    buildBarChartShapes(slide, theme, chart, {
      x: pageX,
      y: top,
      w: totalW,
      h: Math.max(2.4, 6.7 - top),
    });
    return slide;
  }
  const chartTypeKey = chart.type === 'doughnut' ? 'doughnut' : chart.type;
  const chartType = pptx.ChartType?.[chartTypeKey] ?? chartTypeKey;
  const data = chart.series.map((series) => ({
    name: series.name,
    labels: chart.labels,
    values: series.values,
  }));
  if (data.length === 0) return slide;
  const isCircular = chart.type === 'pie' || chart.type === 'doughnut';
  const showValues = !isCircular;
  const chartH = Math.max(2.4, 6.7 - top);
  slide.addChart(chartType, data, {
    x: pageX,
    y: top,
    w: totalW,
    h: chartH,
    chartArea: {
      fill: { color: theme.surface },
      border: { color: theme.border, pt: 0.75 },
      roundedCorners: true,
    },
    showLegend: chart.series.length > 1 || isCircular,
    legendPos: 'b',
    legendColor: theme.text,
    legendFontFace: theme.bodyFont,
    legendFontSize: 11,
    showTitle: Boolean(chart.title),
    title: chart.title,
    titleColor: theme.text,
    titleFontFace: theme.titleFont,
    titleFontSize: 15,
    chartColors: theme.chartColors,
    catAxisLabelColor: theme.text,
    catAxisLabelFontFace: theme.bodyFont,
    catAxisLabelFontSize: 10,
    valAxisLabelColor: theme.muted,
    valAxisLabelFontFace: theme.bodyFont,
    valAxisLabelFontSize: 10,
    catGridLine: { style: 'none' },
    valGridLine: { style: 'none' },
    showValue: showValues,
    dataLabelColor: theme.text,
    dataLabelFontFace: theme.bodyFont,
    dataLabelFontSize: 10,
    ...(showValues ? { dataLabelPosition: chart.type === 'bar' ? 'outEnd' : 't' } : {}),
  });
  return slide;
}

function buildImageSlide(
  pptx: any,
  slideDef: CreatePptxSlide,
  theme: PptxTheme,
  imageData: string | undefined,
) {
  const slide = addSlide(pptx, PPTX_MASTERS.CONTENT, theme);
  const layout = slideDef.layout ?? 'image-right';
  if (layout === 'image-full') {
    if (imageData) {
      addImageFitted(
        slide,
        imageData,
        { x: 0, y: 0, w: PPTX_SLIDE.w, h: PPTX_SLIDE.h },
        'cover',
        slideDef.image?.alt,
      );
      slide.addShape('rect', {
        x: 0,
        y: 4.35,
        w: PPTX_SLIDE.w,
        h: 3.15,
        fill: { color: '0F172A', transparency: 25 },
        line: { color: '0F172A', transparency: 100 },
      });
    }
    if (slideDef.heading) {
      addFittedText(
        slide,
        slideDef.heading,
        { x: 0.75, y: 4.65, w: 11.8, h: 1.05 },
        { fontFace: theme.titleFont, color: 'FFFFFF', bold: true, valign: 'top' },
        [32, 28, 24, 20, 18],
      );
    }
    const caption = slideDef.subheading ?? slideDef.image?.caption ?? '';
    if (caption) {
      addFittedText(
        slide,
        caption,
        { x: 0.75, y: 5.78, w: 11.2, h: 0.75 },
        { fontFace: theme.bodyFont, color: 'E2E8F0', valign: 'top' },
        [16, 15, 14, 13, 12],
      );
    }
    return slide;
  }
  const imageLeft = layout === 'image-left';
  const top = addContentHeader(slide, theme, slideDef.heading, slideDef.subheading);
  const pageX = theme.spacing.pageX;
  const gap = theme.spacing.gap;
  const totalW = PPTX_SLIDE.w - pageX * 2;
  const imageW = 5.35;
  const imageX = imageLeft ? pageX : pageX + totalW - imageW;
  const textX = imageLeft ? pageX + imageW + gap : pageX;
  const textW = totalW - imageW - gap;
  const topY = top;
  const cardH = Math.max(1.8, 6.75 - topY);
  const pad = 0.15;
  addCard(slide, theme, { x: imageX, y: topY, w: imageW, h: cardH });
  if (imageData) {
    const fit = slideDef.image?.fit === 'contain' ? 'contain' : 'cover';
    addImageFitted(
      slide,
      imageData,
      { x: imageX + pad, y: topY + pad, w: imageW - pad * 2, h: cardH - 0.85 },
      fit,
      slideDef.image?.alt,
    );
    const caption = slideDef.image?.caption ?? '';
    if (caption) {
      addFittedText(
        slide,
        caption,
        { x: imageX + pad, y: topY + cardH - 0.6, w: imageW - pad * 2, h: 0.42 },
        { fontFace: theme.bodyFont, color: theme.muted, align: 'center', valign: 'middle' },
        [11, 10, 9],
      );
    }
  } else {
    addFittedText(
      slide,
      slideDef.image?.alt ?? slideDef.image?.caption ?? '',
      { x: imageX + 0.35, y: topY + cardH / 2 - 0.4, w: imageW - 0.7, h: 0.8 },
      { fontFace: theme.bodyFont, color: theme.muted, align: 'center', valign: 'middle' },
      [14, 13, 12],
    );
  }
  const bullets = bulletList(slideDef.bullets);
  if (bullets.length > 0) {
    addBulletList(slide, theme, bullets, { x: textX, y: topY, w: textW, h: cardH }, {
      candidates: [16, 15, 14, 13, 12, 11],
    });
  }
  return slide;
}

function renderSlide(
  pptx: any,
  input: BuildPptxInput,
  theme: PptxTheme,
  slideDef: CreatePptxSlide,
  index: number,
) {
  const layout = (slideDef.layout ?? 'title-content') as PptxLayoutName;
  let slide: any;
  if (layout === 'section') {
    slide = buildSection(pptx, slideDef, theme, index);
  } else if (layout === 'closing') {
    slide = buildClosing(pptx, slideDef, theme);
  } else if (layout === 'quote') {
    slide = buildQuote(pptx, slideDef, theme);
  } else if (layout === 'two-column' || layout === 'comparison') {
    slide = buildTwoColumn(pptx, slideDef, theme, layout === 'comparison');
  } else if (layout === 'kpi') {
    slide = buildKpi(pptx, slideDef, theme);
  } else if (layout === 'process') {
    slide = buildProcess(pptx, slideDef, theme);
  } else if (layout === 'table') {
    slide = buildTable(pptx, slideDef, theme);
  } else if (layout === 'chart') {
    slide = buildChart(pptx, slideDef, theme);
  } else if (layout === 'image-left' || layout === 'image-right' || layout === 'image-full') {
    slide = buildImageSlide(pptx, slideDef, theme, input.slideImages?.[index]);
  } else {
    slide = buildTitleContent(pptx, slideDef, theme);
  }
  if (slide && slideDef.notes) slide.addNotes(slideDef.notes);
  return slide;
}

export function buildPptxPresentation(lib: PptxLib, input: BuildPptxInput): any {
  const pptx = new lib();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = input.title;
  pptx.author = 'Onitask';
  pptx.subject = input.title;
  const theme = resolvePptxTheme(input.theme, input.brand);
  definePptxMasters(pptx, theme, {
    ...(input.logoDataUri ? { logoDataUri: input.logoDataUri } : {}),
  });
  buildCover(pptx, input, theme);
  input.slides.forEach((slideDef, index) => renderSlide(pptx, input, theme, slideDef, index));
  return pptx;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(value as ArrayLike<number>);
}

export async function renderPptxWithLib(
  lib: PptxLib,
  input: BuildPptxInput,
): Promise<Uint8Array> {
  const pptx = buildPptxPresentation(lib, input);
  const output = await pptx.write({ outputType: 'arraybuffer' });
  return toBytes(output);
}
