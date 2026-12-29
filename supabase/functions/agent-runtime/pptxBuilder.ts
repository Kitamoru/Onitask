// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxBuilder.ts
//
// ONIT-67 / PPTX v2: чистая сборка презентации. Библиотека передаётся снаружи:
// Edge — pptxgenjs@4.0.1 с esm.sh, тесты — npm-пакет той же версии.

import { resolvePptxTheme, type PptxBrand, type PptxTheme, type PptxThemeName } from './pptxTheme.ts';

export type PptxSlideLayout =
  | 'title-content'
  | 'section'
  | 'two-column'
  | 'image-left'
  | 'image-right'
  | 'image-full'
  | 'table'
  | 'chart'
  | 'quote'
  | 'closing';

export interface PptxBullet {
  text: string;
  level?: number;
}

export interface PptxColumn {
  heading: string;
  bullets?: string[];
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

export interface CreatePptxSlide {
  layout?: PptxSlideLayout;
  heading?: string;
  subheading?: string;
  bullets?: Array<string | PptxBullet>;
  columns?: PptxColumn[];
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
  slides: CreatePptxSlide[];
}

/** Данные изображений, разрешённые инструментом до рендера (data URI). */
export interface PptxResolvedImages {
  logoDataUri?: string;
  /** Индекс слайда → data URI изображения. */
  slideImages?: Record<number, string>;
}

export type BuildPptxInput = CreatePptxInput & PptxResolvedImages;

export interface PptxLib {
  new (): any;
}

const SLIDE_W = 13.333;
const SLIDE_H = 7.5;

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

function addBullets(slide: any, theme: PptxTheme, entries: PptxBullet[], box: Record<string, number>, fontSize = 18) {
  if (entries.length === 0) return;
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
    fontSize,
    color: theme.text,
    valign: 'top',
    paraSpaceAfter: 8,
  });
}

function addHeader(slide: any, theme: PptxTheme, heading?: string, subheading?: string): number {
  const hasHeading = Boolean(heading);
  if (hasHeading) {
    slide.addShape('rect', {
      x: 0.65,
      y: 0.45,
      w: 0.55,
      h: 0.12,
      fill: { color: theme.accent },
      line: { color: theme.accent, transparency: 100 },
    });
    slide.addText(heading, {
      x: 0.65,
      y: 0.65,
      w: 12.0,
      h: 0.8,
      fontFace: theme.titleFont,
      fontSize: 26,
      bold: true,
      color: theme.text,
      valign: 'top',
    });
    if (subheading) {
      slide.addText(subheading, {
        x: 0.65,
        y: 1.35,
        w: 12.0,
        h: 0.4,
        fontFace: theme.bodyFont,
        fontSize: 14,
        color: theme.muted,
      });
      return 1.95;
    }
    return 1.65;
  }
  if (subheading) {
    slide.addText(subheading, {
      x: 0.65,
      y: 0.65,
      w: 12.0,
      h: 0.6,
      fontFace: theme.bodyFont,
      fontSize: 18,
      color: theme.muted,
    });
    return 1.5;
  }
  return 1.4;
}

function addFooter(slide: any, theme: PptxTheme, pageNumber: number) {
  slide.addShape('line', {
    x: 0.65,
    y: 7.02,
    w: 12.0,
    h: 0,
    line: { color: theme.surface, width: 1 },
  });
  slide.addText('Onitask', {
    x: 0.65,
    y: 7.1,
    w: 4.0,
    h: 0.25,
    fontFace: theme.bodyFont,
    fontSize: 9,
    color: theme.muted,
  });
  slide.addText(String(pageNumber), {
    x: 11.95,
    y: 7.1,
    w: 0.7,
    h: 0.25,
    fontFace: theme.bodyFont,
    fontSize: 9,
    color: theme.muted,
    align: 'right',
  });
}

function addImageBox(slide: any, dataUri: string, box: Record<string, number>) {
  slide.addImage({ data: dataUri, x: box.x, y: box.y, w: box.w, h: box.h });
}

function buildCover(pptx: any, input: BuildPptxInput, theme: PptxTheme) {
  const slide = pptx.addSlide();
  slide.background = { color: theme.background };

  slide.addShape('ellipse', {
    x: 10.15,
    y: 1.15,
    w: 2.35,
    h: 2.35,
    fill: { color: theme.accent, transparency: 30 },
    line: { color: theme.accent, transparency: 100 },
  });
  slide.addShape('rect', {
    x: 11.15,
    y: 5.2,
    w: 1.35,
    h: 1.35,
    fill: { color: theme.primary, transparency: 15 },
    line: { color: theme.primary, transparency: 100 },
  });
  slide.addShape('rect', {
    x: 0.75,
    y: 1.75,
    w: 0.95,
    h: 0.14,
    fill: { color: theme.accent },
    line: { color: theme.accent, transparency: 100 },
  });
  if (input.logoDataUri) {
    slide.addImage({ data: input.logoDataUri, x: 0.75, y: 0.6, w: 1.4, h: 0.6 });
  }
  slide.addText(input.title, {
    x: 0.75,
    y: 2.05,
    w: 9.6,
    h: 2.0,
    fontFace: theme.titleFont,
    fontSize: 38,
    bold: true,
    color: theme.text,
    valign: 'top',
  });
  if (input.subtitle) {
    slide.addText(input.subtitle, {
      x: 0.75,
      y: 4.2,
      w: 9.0,
      h: 1.2,
      fontFace: theme.bodyFont,
      fontSize: 19,
      color: theme.muted,
      valign: 'top',
    });
  }
  slide.addText('Onitask', {
    x: 0.75,
    y: 6.85,
    w: 4.0,
    h: 0.3,
    fontFace: theme.bodyFont,
    fontSize: 10,
    color: theme.muted,
  });
}

function renderSlide(pptx: any, input: BuildPptxInput, theme: PptxTheme, slideDef: CreatePptxSlide, index: number) {
  const slide = pptx.addSlide();
  slide.background = { color: theme.background };
  const layout = slideDef.layout ?? 'title-content';
  const imageData = input.slideImages?.[index];

  if (layout === 'section') {
    slide.addText(String(index + 1).padStart(2, '0'), {
      x: 0.65,
      y: 0.9,
      w: 4.0,
      h: 1.2,
      fontFace: theme.titleFont,
      fontSize: 54,
      bold: true,
      color: theme.accent,
    });
    slide.addShape('rect', {
      x: 0.65,
      y: 2.35,
      w: 1.1,
      h: 0.14,
      fill: { color: theme.primary },
      line: { color: theme.primary, transparency: 100 },
    });
    slide.addText(slideDef.heading ?? '', {
      x: 0.65,
      y: 2.75,
      w: 11.8,
      h: 1.6,
      fontFace: theme.titleFont,
      fontSize: 36,
      bold: true,
      color: theme.text,
      valign: 'top',
    });
    if (slideDef.subheading) {
      slide.addText(slideDef.subheading, {
        x: 0.65,
        y: 4.4,
        w: 11.2,
        h: 1.1,
        fontFace: theme.bodyFont,
        fontSize: 18,
        color: theme.muted,
      });
    }
    addFooter(slide, theme, index + 2);
    if (slideDef.notes) slide.addNotes(slideDef.notes);
    return;
  }

  if (layout === 'closing') {
    slide.addShape('rect', {
      x: 0,
      y: 0,
      w: SLIDE_W,
      h: 0.35,
      fill: { color: theme.primary },
      line: { color: theme.primary, transparency: 100 },
    });
    if (input.logoDataUri) {
      slide.addImage({ data: input.logoDataUri, x: 5.95, y: 1.15, w: 1.4, h: 0.7 });
    }
    slide.addText(slideDef.heading ?? 'Спасибо за внимание', {
      x: 1.2,
      y: 2.5,
      w: 10.9,
      h: 1.5,
      fontFace: theme.titleFont,
      fontSize: 38,
      bold: true,
      color: theme.text,
      align: 'center',
      valign: 'middle',
    });
    if (slideDef.subheading) {
      slide.addText(slideDef.subheading, {
        x: 1.8,
        y: 4.1,
        w: 9.7,
        h: 1.0,
        fontFace: theme.bodyFont,
        fontSize: 18,
        color: theme.muted,
        align: 'center',
      });
    }
    addFooter(slide, theme, index + 2);
    if (slideDef.notes) slide.addNotes(slideDef.notes);
    return;
  }

  if (layout === 'image-full') {
    if (imageData) {
      slide.addImage({ data: imageData, x: 0, y: 0, w: SLIDE_W, h: SLIDE_H });
      slide.addShape('rect', {
        x: 0,
        y: 4.35,
        w: SLIDE_W,
        h: 3.15,
        fill: { color: '0F172A', transparency: 25 },
        line: { color: '0F172A', transparency: 100 },
      });
    } else {
      slide.addShape('rect', {
        x: 0,
        y: 0,
        w: SLIDE_W,
        h: SLIDE_H,
        fill: { color: theme.primary },
        line: { color: theme.primary, transparency: 100 },
      });
    }
    slide.addText(slideDef.heading ?? '', {
      x: 0.75,
      y: 4.65,
      w: 11.8,
      h: 1.1,
      fontFace: theme.titleFont,
      fontSize: 32,
      bold: true,
      color: 'FFFFFF',
    });
    if (slideDef.subheading || slideDef.image?.caption) {
      slide.addText(slideDef.subheading ?? slideDef.image?.caption ?? '', {
        x: 0.75,
        y: 5.8,
        w: 11.2,
        h: 0.7,
        fontFace: theme.bodyFont,
        fontSize: 16,
        color: 'E2E8F0',
      });
    }
    if (slideDef.notes) slide.addNotes(slideDef.notes);
    return;
  }

  if (layout === 'image-left' || layout === 'image-right') {
    const imageLeft = layout === 'image-left';
    const textX = imageLeft ? 6.95 : 0.65;
    const imageX = imageLeft ? 0.65 : 7.35;
    const top = addHeader(slide, theme, slideDef.heading, slideDef.subheading);
    if (imageData) {
      slide.addShape('roundRect', {
        x: imageX,
        y: top,
        w: 5.35,
        h: 4.75,
        fill: { color: theme.surface },
        line: { color: theme.surface, transparency: 100 },
        radius: 0.08,
      });
      addImageBox(slide, imageData, { x: imageX + 0.15, y: top + 0.15, w: 5.05, h: 3.95 });
      const caption = slideDef.image?.caption ?? slideDef.image?.alt ?? '';
      if (caption) {
        slide.addText(caption, {
          x: imageX + 0.15,
          y: top + 4.18,
          w: 5.05,
          h: 0.4,
          fontFace: theme.bodyFont,
          fontSize: 11,
          color: theme.muted,
          align: 'center',
        });
      }
    } else {
      slide.addShape('roundRect', {
        x: imageX,
        y: top,
        w: 5.35,
        h: 4.75,
        fill: { color: theme.surface },
        line: { color: theme.surface, transparency: 100 },
        radius: 0.08,
      });
      slide.addText(slideDef.image?.alt ?? slideDef.image?.caption ?? '', {
        x: imageX + 0.4,
        y: top + 1.9,
        w: 4.55,
        h: 0.9,
        fontFace: theme.bodyFont,
        fontSize: 14,
        color: theme.muted,
        align: 'center',
      });
    }
    addBullets(slide, theme, bulletList(slideDef.bullets), { x: textX, y: top, w: 5.25, h: 4.75 }, 15);
    addFooter(slide, theme, index + 2);
    if (slideDef.notes) slide.addNotes(slideDef.notes);
    return;
  }

  if (layout === 'two-column') {
    const top = addHeader(slide, theme, slideDef.heading, slideDef.subheading);
    const columns = Array.isArray(slideDef.columns) && slideDef.columns.length > 0 ? slideDef.columns : [];
    if (columns.length > 0) {
      columns.slice(0, 2).forEach((column, colIndex) => {
        const x = colIndex === 0 ? 0.65 : 6.75;
        slide.addShape('roundRect', {
          x,
          y: top,
          w: 5.6,
          h: 4.9,
          fill: { color: theme.surface },
          line: { color: theme.surface, transparency: 100 },
          radius: 0.08,
        });
        slide.addShape('rect', {
          x: x + 0.3,
          y: top + 0.28,
          w: 0.6,
          h: 0.1,
          fill: { color: theme.accent },
          line: { color: theme.accent, transparency: 100 },
        });
        slide.addText(column.heading, {
          x: x + 0.3,
          y: top + 0.45,
          w: 5.0,
          h: 0.6,
          fontFace: theme.titleFont,
          fontSize: 18,
          bold: true,
          color: theme.primary,
        });
        addBullets(
          slide,
          theme,
          bulletList(column.bullets),
          { x: x + 0.3, y: top + 1.15, w: 5.0, h: 3.5 },
          14,
        );
      });
    } else {
      addBullets(slide, theme, bulletList(slideDef.bullets), { x: 0.65, y: top, w: 12.0, h: 4.9 }, 16);
    }
    addFooter(slide, theme, index + 2);
    if (slideDef.notes) slide.addNotes(slideDef.notes);
    return;
  }

  if (layout === 'table') {
    const top = addHeader(slide, theme, slideDef.heading, slideDef.subheading);
    const table = slideDef.table;
    if (table) {
      const columns = Math.max(1, table.headers.length || table.rows[0]?.length || 1);
      const colW = 11.95 / columns;
      const headerCells = table.headers.map((header) => ({
        text: header,
        options: {
          bold: true,
          color: theme.onPrimary,
          fill: { color: theme.primary },
          fontSize: 11,
          fontFace: theme.bodyFont,
          valign: 'middle',
        },
      }));
      const bodyRows = table.rows.map((row, rowIndex) =>
        row.map((cell) => ({
          text: String(cell ?? ''),
          options: {
            color: theme.text,
            fill: { color: rowIndex % 2 === 0 ? theme.background : theme.surface },
            fontSize: 10.5,
            fontFace: theme.bodyFont,
            valign: 'middle',
          },
        })),
      );
      const rows = table.headers.length > 0 ? [headerCells, ...bodyRows] : bodyRows;
      if (rows.length > 0) {
        slide.addTable(rows, {
          x: 0.65,
          y: top,
          w: 11.95,
          colW: Array.from({ length: columns }, () => colW),
          border: { type: 'solid', color: theme.surface, pt: 1 },
          autoPage: false,
          fontFace: theme.bodyFont,
        });
      }
      if (table.caption) {
        slide.addText(table.caption, {
          x: 0.65,
          y: 6.45,
          w: 11.95,
          h: 0.35,
          fontFace: theme.bodyFont,
          fontSize: 11,
          color: theme.muted,
        });
      }
    }
    addFooter(slide, theme, index + 2);
    if (slideDef.notes) slide.addNotes(slideDef.notes);
    return;
  }

  if (layout === 'chart') {
    const top = addHeader(slide, theme, slideDef.heading, slideDef.subheading);
    const chart = slideDef.chart;
    if (chart) {
      const chartTypeKey = chart.type === 'doughnut' ? 'doughnut' : chart.type;
      const chartType = pptx.ChartType?.[chartTypeKey] ?? chartTypeKey;
      const data = chart.series.map((series) => ({
        name: series.name,
        labels: chart.labels,
        values: series.values,
      }));
      if (data.length > 0) {
        slide.addChart(chartType, data, {
          x: 0.65,
          y: top,
          w: 11.95,
          h: 4.95,
          showLegend: chart.series.length > 1 || chart.type === 'pie' || chart.type === 'doughnut',
          legendColor: theme.text,
          legendFontFace: theme.bodyFont,
          legendFontSize: 11,
          showTitle: Boolean(chart.title),
          title: chart.title,
          titleColor: theme.text,
          titleFontFace: theme.titleFont,
          titleFontSize: 14,
          chartColors: [theme.primary, theme.accent, 'F59E0B', '64748B'],
          catAxisLabelColor: theme.text,
          valAxisLabelColor: theme.muted,
          dataLabelColor: theme.text,
          showValue: false,
          valGridLine: { color: theme.surface, style: 'solid', size: 1 },
        });
      }
    }
    addFooter(slide, theme, index + 2);
    if (slideDef.notes) slide.addNotes(slideDef.notes);
    return;
  }

  if (layout === 'quote') {
    const top = addHeader(slide, theme);
    slide.addText('“', {
      x: 0.55,
      y: top - 0.35,
      w: 2.4,
      h: 1.8,
      fontFace: theme.titleFont,
      fontSize: 96,
      bold: true,
      color: theme.accent,
      transparency: 25,
    });
    slide.addText(slideDef.heading ?? '', {
      x: 1.2,
      y: top + 0.9,
      w: 11.0,
      h: 2.4,
      fontFace: theme.titleFont,
      fontSize: 28,
      italic: true,
      color: theme.text,
      valign: 'middle',
    });
    slide.addShape('rect', {
      x: 1.2,
      y: top + 3.55,
      w: 0.9,
      h: 0.1,
      fill: { color: theme.primary },
      line: { color: theme.primary, transparency: 100 },
    });
    if (slideDef.subheading) {
      slide.addText(slideDef.subheading, {
        x: 1.2,
        y: top + 3.75,
        w: 10.5,
        h: 0.6,
        fontFace: theme.bodyFont,
        fontSize: 16,
        color: theme.muted,
      });
    }
    addFooter(slide, theme, index + 2);
    if (slideDef.notes) slide.addNotes(slideDef.notes);
    return;
  }

  // title-content (в т.ч. старый формат slides[{heading, bullets}])
  const top = addHeader(slide, theme, slideDef.heading, slideDef.subheading);
  addBullets(slide, theme, bulletList(slideDef.bullets), { x: 0.65, y: top, w: 12.0, h: 6.95 - top }, 17);
  addFooter(slide, theme, index + 2);
  if (slideDef.notes) slide.addNotes(slideDef.notes);
}

export function buildPptxPresentation(lib: PptxLib, input: BuildPptxInput): any {
  const pptx = new lib();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = input.title;
  pptx.author = 'Onitask';
  pptx.subject = input.title;
  const theme = resolvePptxTheme(input.theme, input.brand);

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
