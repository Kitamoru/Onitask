-- 147_calendar_events_provider_only.sql
--
-- Убирает provider='manual' из calendar_events.
--
-- Миграция 145 расширяла CHECK на 'manual' — это было нужно прежней версии
-- /event, которая писала локальное событие, когда календарь не подключён.
-- Такое событие не существует ни в одном календаре: оно видно в приложении,
-- но его нет у пользователя. Это ровно то поведение, которое убрали.
--
-- Теперь calendar_events — зеркало событий провайдера, и provider называет
-- провайдера. Значение 'manual' означало бы запись, которой нет ни у кого.
--
-- Миграция применима в любом порядке относительно 145:
--   - если 145 применена → CHECK расширен, здесь он сужается обратно;
--   - если 145 не применена → CHECK остаётся ('yandex','outlook'), здесь он
--     пересоздаётся с тем же набором.
--
-- Существующие строки с provider='manual' разбираются по connection_id:
--   - connection_id IS NULL → событие не существует ни в одном календаре
--     (старая локальная запись /event). Такие строки удаляются: показать
--     пользователю событие, которого он не создавал, — неправильно;
--   - connection_id IS NOT NULL → строка ссылается на подключённый календарь,
--     то есть событие у провайдера есть, а помечено неверно. Такие строки
--     перемаркировываются в 'yandex' — иначе ограничение не создастся.

DO $$
DECLARE
  v_local_only integer;
  v_relabel integer;
BEGIN
  SELECT count(*) INTO v_local_only
  FROM public.calendar_events
  WHERE provider = 'manual' AND connection_id IS NULL;

  SELECT count(*) INTO v_relabel
  FROM public.calendar_events
  WHERE provider = 'manual' AND connection_id IS NOT NULL;

  RAISE NOTICE 'calendar_events: % local-only rows to delete, % rows to relabel as yandex',
    v_local_only, v_relabel;
END $$;

DELETE FROM public.calendar_events
WHERE provider = 'manual' AND connection_id IS NULL;

UPDATE public.calendar_events
SET provider = 'yandex'
WHERE provider = 'manual' AND connection_id IS NOT NULL;

ALTER TABLE public.calendar_events
  DROP CONSTRAINT IF EXISTS calendar_events_provider_check;

ALTER TABLE public.calendar_events
  ADD CONSTRAINT calendar_events_provider_check
  CHECK (provider IN ('yandex', 'outlook'));

COMMENT ON CONSTRAINT calendar_events_provider_check ON public.calendar_events IS
  'Провайдер источника события. Только yandex и outlook: строки в calendar_events — зеркало событий провайдера, локальных событий (provider=manual) не существует.';

COMMENT ON TABLE public.calendar_events IS
  'Зеркало событий внешних календарей (Яндекс CalDAV). Per-profile (личный календарь). Строка всегда соответствует событию у провайдера: она появляется после успешной записи в CalDAV и удаляется после удаления оттуда.';

-- ════════════════════════════════════════════════════════
-- 3. Колонки метаданных события
-- ════════════════════════════════════════════════════════
--
-- telemost_link и participants добавлены миграцией 145. Здесь они
-- добавляются ещё раз с IF NOT EXISTS: 147 должна работать и тогда, когда
-- 145 ещё не применена, иначе сохранение участников и ссылки на созвон
-- падало бы с ошибкой «столбец не существует».

ALTER TABLE public.calendar_events
  ADD COLUMN IF NOT EXISTS telemost_link text;

ALTER TABLE public.calendar_events
  ADD COLUMN IF NOT EXISTS participants jsonb;

COMMENT ON COLUMN public.calendar_events.telemost_link IS
  'Ссылка на созвон в Яндекс Телемосте (join_url). Заполняется при создании события через бота с флагом "созвон".';

COMMENT ON COLUMN public.calendar_events.participants IS
  'Список участников события в формате jsonb: [{"telegram_id": 123, "name": "Иван"}, ...].';
