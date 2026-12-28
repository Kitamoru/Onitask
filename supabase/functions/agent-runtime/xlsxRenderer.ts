// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/xlsxRenderer.ts
//
// ONIT-65: Edge-обёртка над exceljs с esm.sh. Версия зафиксирована и совпадает
// с devDependency exceljs@4.4.0 (те же байты проверяются в vitest).

import * as exceljsModule from 'https://esm.sh/exceljs@4.4.0';
import { renderXlsxWithLib, type CreateXlsxInput } from './xlsxBuilder.ts';

export function renderXlsx(input: CreateXlsxInput): Promise<Uint8Array> {
  const mod = exceljsModule as never as Record<string, unknown>;
  const lib = ((mod.default as Record<string, unknown> | undefined)?.Workbook ? mod.default : mod) as never;
  return renderXlsxWithLib(lib, input);
}
