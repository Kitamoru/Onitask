'use client';

/**
 * SprintCloseWizard — US-06: распределение незакрытых задач при завершении
 * спринта. Для каждой задачи: «Следующий спринт» / «Бэклог» / «Удалить».
 * После подтверждения вызывает POST /api/sprints/[id]/complete (RPC 189).
 *
 * Список незакрытых задач берётся из стора доски (sprint_id === id и
 * column !== 'done') — тот же источник, что у SprintEditSheet.
 */

import { useEffect, useMemo, useState } from 'react';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button } from '@/components/ui/desk-ui/Button';
import { useData } from '@/contexts/DataContext';
import { taskColumnLabel } from '@/lib/taskColumns';
import {
  completeSprint,
  listWorkspaceSprints,
  type CompleteSprintPayload,
  type SprintListItem,
} from '@/lib/api/sprints';

type Action = 'next_sprint' | 'backlog' | 'delete';

const OPTIONS: Array<{ value: Action; label: string }> = [
  { value: 'next_sprint', label: 'Следующий' },
  { value: 'backlog', label: 'В бэклог' },
  { value: 'delete', label: 'Удалить' },
];

const DAY_MS = 24 * 60 * 60 * 1000;

function toDateOnlyUtc(value: string): Date {
  return new Date(`${value.slice(0, 10)}T00:00:00Z`);
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export interface SprintCloseWizardProps {
  open: boolean;
  onClose: () => void;
  sprint: { id: string; name: string; startDate: string; endDate: string };
  workspaceId?: string;
  /** Вызывается после успешного завершения (родитель обновляет доску). */
  onCompleted: () => void;
}

export function SprintCloseWizard({
  open,
  onClose,
  sprint,
  workspaceId,
  onCompleted,
}: SprintCloseWizardProps) {
  const { state } = useData();

  const tasks = useMemo(
    () =>
      state.tasks.items.filter(
        (t) => t.sprint_id === sprint.id && t.column !== 'done',
      ),
    [state.tasks.items, sprint.id],
  );
  const taskKey = tasks.map((t) => t.id).join(',');

  const nextDates = useMemo(() => {
    const start = toDateOnlyUtc(sprint.startDate);
    const end = toDateOnlyUtc(sprint.endDate);
    const durationDays = Math.max(
      1,
      Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1,
    );
    const nextStart = new Date(end.getTime() + DAY_MS);
    const nextEnd = new Date(nextStart.getTime() + (durationDays - 1) * DAY_MS);
    return { start: isoDate(nextStart), end: isoDate(nextEnd) };
  }, [sprint.startDate, sprint.endDate]);

  const [choices, setChoices] = useState<Record<string, Action>>({});
  const [target, setTarget] = useState<string>('__new__');
  const [planned, setPlanned] = useState<SprintListItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nextSprintName, setNextSprintName] = useState('Следующий спринт');
  const [nextSprintGoal, setNextSprintGoal] = useState('');

  useEffect(() => {
    if (!open) return;
    setNextSprintName('Следующий спринт');
    setNextSprintGoal('');
  }, [open, sprint.id]);

  useEffect(() => {
    if (!open) return;
    const next: Record<string, Action> = {};
    for (const task of tasks) next[task.id] = 'next_sprint';
    setChoices(next);
    setError(null);
    setSubmitting(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sprint.id, taskKey]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setTarget('__new__');
    listWorkspaceSprints(workspaceId).then(({ sprints }) => {
      if (cancelled) return;
      const options = sprints.filter(
        (s) =>
          s.id !== sprint.id &&
          (s.status === 'planning' || s.status === 'active'),
      );
      setPlanned(options);
      if (options.length > 0) setTarget(options[0].id);
    });
    return () => {
      cancelled = true;
    };
  }, [open, sprint.id, workspaceId]);

  const setChoice = (taskId: string, action: Action) => {
    setChoices((prev) => ({ ...prev, [taskId]: action }));
  };
  const setAll = (action: Action) => {
    setChoices(Object.fromEntries(tasks.map((t) => [t.id, action])));
  };

  const hasDelete = tasks.some((t) => choices[t.id] === 'delete');
  const usingNewSprint =
    target === '__new__' && tasks.some((t) => (choices[t.id] ?? 'next_sprint') === 'next_sprint');

  const handleConfirm = async () => {
    if (submitting) return;
    if (usingNewSprint && !nextSprintName.trim()) {
      setError('Укажите название следующего спринта');
      return;
    }
    setSubmitting(true);
    setError(null);

    const resolutions: CompleteSprintPayload['resolutions'] = tasks.map((task) => {
      const action = choices[task.id] ?? 'next_sprint';
      if (action === 'next_sprint' && target !== '__new__') {
        return { task_id: task.id, action, target_sprint_id: target };
      }
      return { task_id: task.id, action };
    });

    const payload: CompleteSprintPayload = {
      resolutions,
      ...(usingNewSprint
        ? {
            next_sprint: {
              name: nextSprintName.trim(),
              start_date: nextDates.start,
              end_date: nextDates.end,
              ...(nextSprintGoal.trim() ? { goal: nextSprintGoal.trim() } : {}),
            },
          }
        : {}),
    };

    const res = await completeSprint(sprint.id, payload);
    setSubmitting(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    onCompleted();
  };

  return (
    <BottomSheet open={open} onClose={onClose}>
      <div className="flex flex-col gap-4 px-4 pb-6 pt-2">
        <div>
          <h2 className="text-[19px] font-medium text-text">Завершение спринта</h2>
          <p className="mt-1 text-[13px] text-text-muted">
            {sprint.name} · незакрытых задач: {tasks.length}
          </p>
        </div>

        {tasks.length === 0 ? (
          <div className="rounded-md border border-white/10 bg-white/[0.04] px-3 py-3 text-[14px] text-text-muted">
            Все задачи спринта выполнены — спринт можно завершить.
          </div>
        ) : (
          <>
            {planned.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <select
                  id="sprint-close-target"
                  aria-label="Следующий спринт: куда переносить задачи"
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                  className="w-full rounded-md border border-white/10 bg-white/[0.04] px-3 py-2 text-[14px] text-text outline-none"
                >
                  {planned.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                  <option value="__new__">
                    Создать следующий ({nextDates.start} – {nextDates.end})
                  </option>
                </select>
              </div>
            )}

            {usingNewSprint && (
              <div className="flex flex-col gap-2 rounded-md border border-white/10 bg-white/[0.04] p-3">
                <span className="text-[12px] text-text-muted">
                  Новый спринт: {nextDates.start} – {nextDates.end}
                </span>
                <label className="flex flex-col gap-1 text-[12px] text-text-muted">
                  Название следующего спринта
                  <input
                    value={nextSprintName}
                    onChange={(e) => setNextSprintName(e.target.value)}
                    maxLength={120}
                    disabled={submitting}
                    placeholder="Например, Спринт 12"
                    className="w-full rounded-md border border-white/10 bg-white/[0.04] px-3 py-2 text-[14px] text-text outline-none placeholder:text-text-muted"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-text-muted">
                  Цель следующего спринта
                  <input
                    value={nextSprintGoal}
                    onChange={(e) => setNextSprintGoal(e.target.value)}
                    maxLength={500}
                    disabled={submitting}
                    placeholder="Необязательно"
                    className="w-full rounded-md border border-white/10 bg-white/[0.04] px-3 py-2 text-[14px] text-text outline-none placeholder:text-text-muted"
                  />
                </label>
                {!nextSprintName.trim() && (
                  <span className="text-[12px] text-red-400">
                    Укажите название следующего спринта
                  </span>
                )}
              </div>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setAll('next_sprint')}
                className="flex-1 rounded-md border border-white/10 bg-white/[0.04] px-2 py-2 text-[13px] text-text"
              >
                Все в следующий
              </button>
              <button
                type="button"
                onClick={() => setAll('backlog')}
                className="flex-1 rounded-md border border-white/10 bg-white/[0.04] px-2 py-2 text-[13px] text-text"
              >
                Все в бэклог
              </button>
            </div>

            <div className="flex max-h-[42vh] flex-col gap-2 overflow-y-auto pr-1">
              {tasks.map((task) => {
                const current = choices[task.id] ?? 'next_sprint';
                return (
                  <div
                    key={task.id}
                    className="rounded-md border border-white/10 bg-white/[0.04] p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 break-words text-[14px] font-medium text-text">
                        {task.title || '(без названия)'}
                      </span>
                      <span className="shrink-0 text-[12px] text-text-muted">
                        {task.full_id}
                      </span>
                    </div>
                    <div className="mt-1 text-[12px] text-text-muted">
                      {taskColumnLabel(task.column)}
                    </div>
                    <div className="mt-2 grid grid-cols-3 gap-1.5">
                      {OPTIONS.map((opt) => {
                        const active = current === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setChoice(task.id, opt.value)}
                            aria-pressed={active}
                            className={
                              active
                                ? 'rounded-md border border-transparent bg-[var(--color-accent)] px-2 py-1.5 text-[12px] font-medium text-accent-ink'
                                : 'rounded-md border border-white/10 bg-transparent px-2 py-1.5 text-[12px] text-text-muted'
                            }
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            {hasDelete && (
              <p className="text-[12px] leading-4 text-red-400">
                Задачи с выбором «Удалить» будут удалены безвозвратно вместе с
                комментариями и вложениями.
              </p>
            )}
          </>
        )}

        {error && <div className="text-[12px] text-red-400">{error}</div>}

        <div className="flex flex-col gap-2">
          <Button
            variant="solid"
            onClick={handleConfirm}
            disabled={submitting || (usingNewSprint && !nextSprintName.trim())}
          >
            {submitting ? 'Завершаем…' : 'Завершить спринт'}
          </Button>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="py-1 text-center text-[13px] text-text-muted disabled:opacity-40"
          >
            Отмена
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
