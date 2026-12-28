// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxRenderer.ts
//
// ONIT-67: Edge-обёртка над pptxgenjs с esm.sh. Версия зафиксирована и
// совпадает с devDependency pptxgenjs@4.0.1.

import * as pptxModule from 'https://esm.sh/pptxgenjs@4.0.1';
import { renderPptxWithLib, type CreatePptxInput } from './pptxBuilder.ts';

export function renderPptx(input: CreatePptxInput): Promise<Uint8Array> {
  const mod = pptxModule as never as Record<string, unknown>;
  const lib = ((mod.default as PptxLibCtor | undefined) ?? (mod as unknown as PptxLibCtor));
  return renderPptxWithLib(lib as never, input);
}

type PptxLibCtor = new () => unknown;
