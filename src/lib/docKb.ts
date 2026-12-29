// src/lib/docKb.ts
// Строгий резолвер флага базы знаний доски (doc_kb_config.enabled).
// Флаг — согласие использовать документы в AI; наличие файлов его не включает.

export function resolveDocKbEnabled(docKbConfig: unknown): boolean {
  if (!docKbConfig || typeof docKbConfig !== 'object' || Array.isArray(docKbConfig)) {
    return false;
  }
  return (docKbConfig as { enabled?: unknown }).enabled === true;
}
