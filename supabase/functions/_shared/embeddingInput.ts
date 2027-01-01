// supabase/functions/_shared/embeddingInput.ts
// Ограничение длины входа эмбеддингов e5-large (NeuralDeep).
//
// У e5-large окно 512 токенов НА КАЖДЫЙ элемент input (суммарный лимит
// запроса — 105 600 символов, т.е. размер батча тут ни при чём). Точного
// символьного предела, безопасного для любого текста, нет: плотные числа и
// эмодзи токенизируются почти посимвольно. 900 символов (как CHUNK_SIZE в
// doc-process) укладываются в окно для обычного текста, а для патологических
// случаев task-embed при 400 уменьшает лимит и считает элементы по одному.

export const MAX_EMBEDDING_CHARS = 900;

/**
 * Обрезает текст до maxChars. Если рядом с границей есть пробел — режет по
 * границе слова, чтобы не оставлять полуслова; иначе — жёсткий срез.
 */
export function truncateForEmbedding(
  text: string,
  maxChars: number = MAX_EMBEDDING_CHARS,
): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;

  const hardCut = text.slice(0, maxChars);
  const lastSpace = hardCut.lastIndexOf(' ');
  if (lastSpace >= Math.floor(maxChars * 0.6)) {
    return hardCut.slice(0, lastSpace).trimEnd();
  }
  return hardCut.trimEnd();
}
