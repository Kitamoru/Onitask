// supabase/functions/_shared/docChunking.ts
// Чанкер текста для doc-process (вынесен в общий модуль для тестируемости).

export const DEFAULT_MIN_CHUNK_LENGTH = 40;

export function* iterateChunks(
  text: string,
  size: number,
  overlap: number,
  minChunkLength: number = DEFAULT_MIN_CHUNK_LENGTH,
): Generator<string> {
  let start = 0;

  while (start < text.length) {
    const end = Math.min(start + size, text.length);
    let chunkEnd = end;

    if (end < text.length) {
      // Минимальная позиция, ниже которой границу почти не принимаем
      // (чтобы чанки не становились слишком короткими)
      const minPos = start + Math.floor(size * 0.28);

      // 1. Абзац
      const paragraphBreak = text.lastIndexOf('\n\n', end - 1);
      if (paragraphBreak >= minPos) {
        chunkEnd = paragraphBreak;
      } else {
        // 2. Строка
        const lineBreak = text.lastIndexOf('\n', end - 1);
        if (lineBreak >= minPos) {
          chunkEnd = lineBreak;
        } else {
          // 3. Конец предложения (. ! ?)
          let sentenceEnd = -1;
          for (const ch of ['.', '!', '?']) {
            let pos = text.lastIndexOf(ch, end - 1);
            while (pos >= minPos) {
              const next = text[pos + 1];
              // После знака должен быть пробел, перенос или конец
              if (
                next === undefined ||
                next === ' ' ||
                next === '\n' ||
                next === '\r' ||
                next === '\t'
              ) {
                sentenceEnd = Math.max(sentenceEnd, pos + 1);
                break;
              }
              pos = text.lastIndexOf(ch, pos - 1);
            }
          }

          if (sentenceEnd >= minPos) {
            chunkEnd = sentenceEnd;
          } else {
            // 4. ; или :
            let punctEnd = -1;
            for (const ch of [';', ':']) {
              const pos = text.lastIndexOf(ch, end - 1);
              if (pos >= minPos) {
                punctEnd = Math.max(punctEnd, pos + 1);
              }
            }

            if (punctEnd >= minPos) {
              chunkEnd = punctEnd;
            } else {
              // 5. Любой whitespace (самое важное — не резать слово)
              // Ищем с конца максимально близко к end
              let spacePos = -1;
              for (let i = end - 1; i >= minPos; i--) {
                const c = text[i];
                if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
                  spacePos = i;
                  break;
                }
              }

              if (spacePos >= minPos) {
                chunkEnd = spacePos;
              } else {
                // 6. Расширенный поиск пробела (даже раньше minPos)
                // Лучше более короткий чанк, чем разрез слова
                for (let i = end - 1; i > start + 20; i--) {
                  const c = text[i];
                  if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
                    chunkEnd = i;
                    break;
                  }
                }
                // Если и тут ничего — оставляем hard cut (крайне редко)
              }
            }
          }
        }
      }
    }

    const chunk = text.slice(start, chunkEnd).trim();
    if (chunk.length >= minChunkLength) {
      yield chunk;
    }

    // Последний фрагмент дошёл до конца текста: без этого break цикл
    // выдавал ещё один обрезанный хвост-дубль длиной overlap.
    if (chunkEnd >= text.length) break;

    // Следующая позиция с overlap
    let nextStart = chunkEnd - overlap;
    if (nextStart <= start) {
      nextStart = chunkEnd; // защита от бесконечного цикла
    }
    start = nextStart;

    if (start >= text.length) break;
  }
}
