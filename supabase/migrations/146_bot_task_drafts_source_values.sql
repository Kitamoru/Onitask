-- 146_bot_task_drafts_source_values.sql
--
-- Расширяет CHECK на source в bot_task_drafts.
--
-- Код бота пишет в черновик четыре значения помимо уже разрешённых:
--   'voice_with_caption' — голосовое с подписью (route.ts, pending-задача)
--   'audio_file'         — голосовое, присланное файлом (route.ts)
--   'video_note'         — круглое видео (route.ts, сообщение об ошибке)
--
-- Ни одно из них не входило в CHECK из миграции 032
-- ('nl','voice','manual','mcp','bot','pending'), поэтому INSERT падал с
-- violation и бот отвечал «Не удалось сохранить черновик» вместо создания
-- задачи. Голосовой путь задачи был сломан целиком.
--
-- Миграция аддитивная: новые значения только разрешаются, старые не
-- трогаются. apply_migration выполняется целиком.

ALTER TABLE public.bot_task_drafts
  DROP CONSTRAINT IF EXISTS bot_task_drafts_source_check;

ALTER TABLE public.bot_task_drafts
  ADD CONSTRAINT bot_task_drafts_source_check
  CHECK (source IN (
    'nl',
    'voice',
    'voice_with_caption',
    'audio_file',
    'video_note',
    'manual',
    'mcp',
    'bot',
    'pending'
  ));

COMMENT ON CONSTRAINT bot_task_drafts_source_check ON public.bot_task_drafts IS
  'Допустимые источники черновика. Кроме обычных (nl/voice/manual/mcp/bot/pending) — voice_with_caption, audio_file и video_note: бот пишет их при разборе голосового сообщения задачи.';

-- ============================================================================
-- 2. Индекс по ожидающим маркерам
-- ============================================================================
--
-- Миграция 033 создавала idx_bot_task_drafts_pending_chat с условием
-- WHERE status = 'pending'. Колонки status в bot_task_drafts нет и никогда
-- не было (030 создаёт таблицу с source, без status), поэтому индекс
-- ссылался на несуществующую колонку.
--
-- Настоящий маркер ожидания — это source = 'pending' (миграция 032), так
-- что индекс пересоздаётся на нём. Условие WHERE source = 'pending'
-- оставляет в индексе только маркеры, а не все черновики.
--
-- DROP делается в DO-блоке с IF EXISTS: если индекс не был создан (а он и
-- не мог быть при применении 033), DROP не должен валить миграцию.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'bot_task_drafts'
      AND indexname = 'idx_bot_task_drafts_pending_chat'
  ) THEN
    EXECUTE 'DROP INDEX public.idx_bot_task_drafts_pending_chat';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_bot_task_drafts_pending_chat
  ON public.bot_task_drafts(chat_id, created_at DESC)
  WHERE source = 'pending';
