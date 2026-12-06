-- 152: пользовательский статус участника (общий на все доски).
--
-- Статус один на человека, а не на доску: «в отпуске» / «на больничном» —
-- это про человека. Поэтому колонка живёт в profiles, а не в workers.
-- Набор значений фиксирован и совпадает с src/lib/userStatuses.ts:
-- UI, API-валидация и CHECK не могут разойтись.
--
-- status = NULL — «без статуса» (эмодзи рядом с именем не рисуется).

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS status text,
  ADD COLUMN IF NOT EXISTS status_updated_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'profiles_status_check'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_status_check
      CHECK (status IS NULL OR status IN ('work', 'meeting', 'vacation', 'sick', 'away', 'dnd'));
  END IF;
END $$;

COMMENT ON COLUMN public.profiles.status IS
  'Пользовательский статус: work | meeting | vacation | sick | away | dnd | NULL (без статуса)';
