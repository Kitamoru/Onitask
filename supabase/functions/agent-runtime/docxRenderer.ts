// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/docxRenderer.ts
//
// ONIT-64: Edge-обёртка над docx с esm.sh. Версия зафиксирована и совпадает с
// devDependency docx@9.21.0 (те же байты проверяются в vitest).

import * as docxLib from 'https://esm.sh/docx@9.21.0';
import { renderDocxWithLib, type CreateDocxInput } from './docxBuilder.ts';

export function renderDocx(input: CreateDocxInput): Promise<Uint8Array> {
  return renderDocxWithLib(docxLib as never, input);
}
