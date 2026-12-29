// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxMasters.ts
//
// PPTX v3: defineSlideMaster()-шаблоны для create_pptx. Мастера задают
// фон/акценты/футер/номер и геометрию текстовых плейсхолдеров; таблицы,
// графики и изображения позиционируются по тем же PPTX_BOXES из builder'а.

import type { PptxTheme } from './pptxTheme.ts';
import {
  PPTX_BOXES,
  PPTX_SLIDE,
  fitContainBox,
  readDataUriDimensions,
  type Box,
} from './pptxLayouts.ts';

export const PPTX_MASTERS = {
  COVER: 'ONIT_V3_COVER',
  SECTION: 'ONIT_V3_SECTION',
  CONTENT: 'ONIT_V3_CONTENT',
  TWO_COLUMN: 'ONIT_V3_TWO_COL',
  METRIC: 'ONIT_V3_METRIC',
  PROCESS: 'ONIT_V3_PROCESS',
  TABLE: 'ONIT_V3_TABLE',
  CHART: 'ONIT_V3_CHART',
  QUOTE: 'ONIT_V3_QUOTE',
  CLOSING: 'ONIT_V3_CLOSING',
} as const;

export interface PptxMasterOptions {
  logoDataUri?: string;
}

function placeholder(
  name: string,
  type: string,
  box: Box,
  _style: Record<string, unknown>,
) {
  // ВАЖНО: PptxGenJS мержит опции placeholder'а поверх опций текста слайда
  // (Object.assign(itemOpts, placeHold.options)), поэтому в мастере оставляем
  // только геометрию. Цвет, кегль, начертание и выравнивание задаёт слайд —
  // иначе автоподбор кегля и контраст на обложке перезаписываются мастером.
  return {
    placeholder: {
      options: {
        name,
        type,
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
      },
      text: '',
    },
  };
}

function logoObject(dataUri: string, box: Box) {
  const dims = readDataUriDimensions(dataUri);
  const fitted = fitContainBox(box, dims);
  return { image: { data: dataUri, x: fitted.x, y: fitted.y, w: fitted.w, h: fitted.h } };
}

function baseChrome(theme: PptxTheme): any[] {
  const pageW = PPTX_SLIDE.w - theme.spacing.pageX * 2;
  return [
    {
      rect: {
        x: theme.spacing.pageX,
        y: 0.45,
        w: 0.55,
        h: 0.12,
        fill: { color: theme.accent },
        line: { color: theme.accent, transparency: 100 },
      },
    },
    {
      line: {
        x: theme.spacing.pageX,
        y: theme.spacing.footerY,
        w: pageW,
        h: 0,
        line: { color: theme.border, width: 0.75 },
      },
    },
    {
      text: {
        text: 'Onitask',
        options: {
          x: theme.spacing.pageX,
          y: 7.1,
          w: 4.0,
          h: 0.25,
          fontFace: theme.bodyFont,
          fontSize: 9,
          color: theme.muted,
          margin: 0,
        },
      },
    },
  ];
}

function contentChromeObjects(theme: PptxTheme): any[] {
  return [
    ...baseChrome(theme),
    placeholder('title', 'title', PPTX_BOXES.title, {
      fontFace: theme.titleFont,
      fontSize: theme.typeScale.h1,
      bold: true,
      color: theme.text,
    }),
    placeholder('subtitle', 'body', PPTX_BOXES.subtitle, {
      fontFace: theme.bodyFont,
      fontSize: 14,
      color: theme.muted,
    }),
  ];
}

function slideNumberOptions(theme: PptxTheme) {
  return {
    x: 11.95,
    y: 7.1,
    w: 0.72,
    h: 0.25,
    fontFace: theme.bodyFont,
    fontSize: 10,
    color: theme.muted,
    align: 'right',
  };
}

export function definePptxMasters(
  pptx: any,
  theme: PptxTheme,
  options: PptxMasterOptions = {},
): void {
  const logo = typeof options.logoDataUri === 'string' && options.logoDataUri ? options.logoDataUri : null;

  // 1. Обложка
  const coverObjects: any[] = [
    {
      ellipse: {
        x: 10.15,
        y: 1.15,
        w: 2.35,
        h: 2.35,
        fill: { color: theme.accent, transparency: 75 },
        line: { color: theme.accent, transparency: 100 },
      },
    },
    {
      rect: {
        x: 11.15,
        y: 5.2,
        w: 1.35,
        h: 1.35,
        fill: { color: theme.primary, transparency: 80 },
        line: { color: theme.primary, transparency: 100 },
      },
    },
    {
      rect: {
        x: 0.75,
        y: 1.5,
        w: 0.95,
        h: 0.14,
        fill: { color: theme.accent },
        line: { color: theme.accent, transparency: 100 },
      },
    },
    placeholder('coverTitle', 'title', PPTX_BOXES.coverTitle, {
      fontFace: theme.titleFont,
      fontSize: theme.typeScale.coverTitle,
      bold: true,
      color: theme.text,
    }),
    placeholder('coverSubtitle', 'body', PPTX_BOXES.coverSubtitle, {
      fontFace: theme.bodyFont,
      fontSize: theme.typeScale.coverSubtitle,
      color: theme.muted,
    }),
    {
      text: {
        text: 'Onitask',
        options: {
          x: 0.75,
          y: 6.85,
          w: 4.0,
          h: 0.3,
          fontFace: theme.bodyFont,
          fontSize: 10,
          color: theme.muted,
          margin: 0,
        },
      },
    },
  ];
  if (logo) coverObjects.push(logoObject(logo, PPTX_BOXES.logoCover));
  pptx.defineSlideMaster({
    title: PPTX_MASTERS.COVER,
    background: { color: theme.background },
    objects: coverObjects,
  });

  // 2. Section
  pptx.defineSlideMaster({
    title: PPTX_MASTERS.SECTION,
    background: { color: theme.background },
    slideNumber: slideNumberOptions(theme),
    objects: [
      ...baseChrome(theme),
      {
        rect: {
          x: 0.65,
          y: 2.3,
          w: 1.1,
          h: 0.14,
          fill: { color: theme.primary },
          line: { color: theme.primary, transparency: 100 },
        },
      },
      placeholder('sectionTitle', 'title', PPTX_BOXES.sectionTitle, {
        fontFace: theme.titleFont,
        fontSize: 36,
        bold: true,
        color: theme.text,
      }),
      placeholder('sectionSubtitle', 'body', PPTX_BOXES.sectionSubtitle, {
        fontFace: theme.bodyFont,
        fontSize: 18,
        color: theme.muted,
      }),
    ],
  });

  // 3. Контентные мастеры (общий chrome, разные имена под пресеты)
  const contentNames = [
    PPTX_MASTERS.CONTENT,
    PPTX_MASTERS.TWO_COLUMN,
    PPTX_MASTERS.METRIC,
    PPTX_MASTERS.PROCESS,
    PPTX_MASTERS.TABLE,
    PPTX_MASTERS.CHART,
  ];
  for (const title of contentNames) {
    pptx.defineSlideMaster({
      title,
      background: { color: theme.background },
      slideNumber: slideNumberOptions(theme),
      objects: contentChromeObjects(theme),
    });
  }

  // 4. Quote
  pptx.defineSlideMaster({
    title: PPTX_MASTERS.QUOTE,
    background: { color: theme.background },
    slideNumber: slideNumberOptions(theme),
    objects: [
      ...baseChrome(theme),
      {
        text: {
          text: '“',
          options: {
            x: 0.55,
            y: 0.85,
            w: 2.4,
            h: 1.8,
            fontFace: theme.titleFont,
            fontSize: 96,
            bold: true,
            color: theme.accent,
            transparency: 75,
            margin: 0,
          },
        },
      },
      {
        rect: {
          x: 1.2,
          y: 4.3,
          w: 0.9,
          h: 0.1,
          fill: { color: theme.primary },
          line: { color: theme.primary, transparency: 100 },
        },
      },
      placeholder('quoteText', 'body', PPTX_BOXES.quoteText, {
        fontFace: theme.titleFont,
        fontSize: 28,
        italic: true,
        color: theme.text,
        valign: 'middle',
      }),
      placeholder('quoteAuthor', 'body', PPTX_BOXES.quoteAuthor, {
        fontFace: theme.bodyFont,
        fontSize: 16,
        color: theme.muted,
      }),
    ],
  });

  // 5. Closing
  const closingObjects: any[] = [
    {
      rect: {
        x: 0,
        y: 0,
        w: PPTX_SLIDE.w,
        h: 0.35,
        fill: { color: theme.primary },
        line: { color: theme.primary, transparency: 100 },
      },
    },
    ...baseChrome(theme),
    placeholder('closingTitle', 'title', PPTX_BOXES.closingTitle, {
      fontFace: theme.titleFont,
      fontSize: 38,
      bold: true,
      color: theme.text,
      align: 'center',
      valign: 'middle',
    }),
    placeholder('closingSubtitle', 'body', PPTX_BOXES.closingSubtitle, {
      fontFace: theme.bodyFont,
      fontSize: 18,
      color: theme.muted,
      align: 'center',
    }),
  ];
  if (logo) closingObjects.push(logoObject(logo, PPTX_BOXES.logoClosing));
  pptx.defineSlideMaster({
    title: PPTX_MASTERS.CLOSING,
    background: { color: theme.background },
    slideNumber: slideNumberOptions(theme),
    objects: closingObjects,
  });
}
