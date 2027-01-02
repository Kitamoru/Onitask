'use client';

/**
 * TaskViewEdit — 2-in-1 task component (view/edit modes).
 *
 * View mode: all fields are disabled/readonly with a solid "Редактировать" button.
 * Edit mode: all fields are active with save/cancel actions.
 *
 * Layout: single canvas with sections:
 * - Ключевой контекст (название, описание, дедлайн)
 * - Стоимость (SP/CW steppers)
 * - Ответственность (исполнитель, проверяющий)
 * - Дополнительный контекст (чеклист, связанные, внешние ссылки)
 * - Файлы
 *
 * Segments: "Общее" / "Комментарии"
 */
import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  memo,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Upload, X, Loader2, CheckCircle2, AlertCircle, Download, ChevronLeft,
} from 'lucide-react';
import {
  SHEET_CHROME_HEIGHT_PX,
  SHEET_CONTENT_MAX_HEIGHT,
  BottomSheet,
} from '@/components/ui/BottomSheet';
import {
  TextArea,
  Button,
  NotchedPanel,
  Stepper,
  Segments,
  SectionHeader,
  Card,
  CountBadge,
} from '@/components/ui/desk-ui';
import { SingleDateField } from '@/components/ui/SingleDateField';
import { formatBytes } from '@/lib/format';
import { SingleDateSheet } from '@/components/ui/SingleDateSheet';
import {
  COGNITIVE_WEIGHT_VALUES,
  storyPointCostLabel,
  type StoryPointHours,
} from '@/lib/storyPoints';
import type { TaskEntity, TaskHintSource, WorkerCardData, LatestTaskSubmission, EvaluationConfig } from '@/types/flowboard';
import {
  getTaskAttachments,
  uploadTaskAttachments,
  deleteTaskAttachment,
  signTaskAttachment,
  patchTask,
  createTask,
  deleteTask,
  getLatestTaskSubmission,
  reviewTask,
  stopTaskAgent,
  type TaskAttachment,
} from '@/lib/api/flow';
import ParticipantCard from './ParticipantCard';
import { WorkerSelectSheet } from './WorkerSelectSheet';
import { MoveTaskSheet } from './MoveTaskSheet';
import { getTaskPermission } from '@/lib/taskPermissions';
import { isReviewBypassBlocked, REVIEW_BYPASS_BLOCKED } from '@/lib/reviewDecision';
import { ReviewDecisionBlock } from './ReviewDecisionBlock';
import { TaskCommentsPanel } from './TaskCommentsPanel';
import { addTaskTags, normalizeTaskTags } from '@core/taskTags';
import { ExternalLinksCard, type ExternalLink } from '@/components/desk-create/ExternalLinksCard';
import { RelatedTasksSection } from './RelatedTasksSection';
import { SubtasksSection } from './SubtasksSection';
import type { AffectedTaskState } from '@/types/taskRelations';

/** Максимальное число файлов на задачу (синхронизировано с backend-лимитом) */
const MAX_ATTACHMENTS = 5;

export interface TaskViewEditProps {
  /** Whether the bottom sheet is open */
  open: boolean;
  /** Callback when the bottom sheet is closed */
  onClose: () => void;
  /** Task data (empty for new task) */
  task?: Partial<TaskEntity> | null;
  /** Available workers for assignment */
  workers: WorkerCardData[];
  /** Mode: view (readonly) or edit (editable) */
  mode?: 'view' | 'edit';
  /** Callback on save */
  onSave?: (task: TaskEntity) => void;
  /** Called immediately after successful task deletion (before onClose) */
  onDelete?: (taskId: string) => void;
    /** Callback when the user moves the task to a different column (optimistic — called immediately) */
  onMoveTask?: (taskId: string, newColumn: string) => void;
  /** REV-01: вызывается после approve/fix с обогащённой задачей (для sync store) */
  onReviewResolved?: (task: TaskEntity) => void;
  /** Current board evaluation settings */
  evaluation: EvaluationConfig;
  /** Current user's worker ID (for highlighting own comments on the right) */
  currentUserId?: string;
  /** All tasks on the active board — used by the related-task picker. */
  availableTasks?: TaskEntity[];
  /** Open an incident task and keep the current task in navigation history. */
  onOpenTask?: (taskId: string) => void;
  /** Return from a task opened through the related-task section. */
  onBack?: () => void;
  canGoBack?: boolean;
  /** Sync is_blocked/version after a relation mutation. */
  onTaskStateChange?: (state: AffectedTaskState) => void;
  /** ONIT-91 / UC-03: 409 version_conflict — перечитать актуальное состояние. */
  onVersionConflict?: () => void;
  /** FILE-03: initial tab for deep-link «Обсудить задачу» → comments */
  initialTab?: 'general' | 'comments';
  /** SUB-01: подзадача, которую надо раскрыть и подсветить (deep link из TG). */
  highlightSubtaskId?: string | null;
  /** SUB-01: подзадача, которую надо открыть (тап по подзадаче в стриме). */
  openSubtaskId?: string | null;
  /** Сообщает, что шторка подзадачи закрыта — сбрасывает одноразовый запрос. */
  onSubtaskSheetClose?: () => void;
  /** SUB-01: сдача подзадачи — форма живёт на странице, здесь перехват. */
  onSubtaskSubmitRequest?: (
    subtaskId: string,
    targetColumn: 'review' | 'done',
  ) => void;
  /**
   * Рисовать шторку ПОВЕРХ другой (`BottomSheet` со `stacked`, z-index 9999).
   *
   * Нужен для открытия задачи из шторки воркера: у `WorkerSheet` свой
   * transform-контекст, и обычная карточка легла бы ПОД него — выглядело бы
   * как «ничего не открылось». Именно на этом уже дважды уезжал баг с
   * `WorkerSelectSheet`, теперь на него стоит сторож
   * `tests/components/stackedSheetGuard.test.ts`.
   */
  stacked?: boolean;
  /** Custom className */
  className?: string;
}

/* ------------------------------------------------------------------ */
/*  Memoized sections (prevent full-tree re-renders on every keystroke) */
/* ------------------------------------------------------------------ */

const KeyContextSection = memo(function KeyContextSection({
  title,
  description,
  deadline,
  isView,
  onTitleChange,
  onDescriptionChange,
  onOpenDate,
}: {
  title: string;
  description: string;
  deadline: Date | null;
  isView: boolean;
  onTitleChange: (v: string) => void;
  onDescriptionChange: (v: string) => void;
  onOpenDate: () => void;
}) {
  const viewFieldStyle = isView
    ? {
        color: 'var(--color-text-primary)',
        opacity: 1,
        WebkitTextFillColor: 'var(--color-text-primary)',
      }
    : undefined;

  return (
    <section>
      <SectionHeader title="Ключевой контекст" />
      <div className="flex flex-col gap-3">
        <TextArea
          value={title}
          onChange={onTitleChange}
          placeholder="Название задачи"
          disabled={isView}
          maxLength={500}
          corner="field"
          className="disabled:text-text"
          style={viewFieldStyle}
        />
        <TextArea
          value={description}
          onChange={onDescriptionChange}
          placeholder="Описание задачи"
          disabled={isView}
          maxLength={5000}
          corner="field"
          className="disabled:text-text"
          style={viewFieldStyle}
        />
        <SingleDateField
          date={deadline}
          onOpen={onOpenDate}
          placeholder="Дата окончания"
          disabled={isView}
        />
      </div>
    </section>
  );
});

const AiHintSection = memo(function AiHintSection({
  hint,
  sources,
}: {
  hint: string;
  sources: TaskHintSource[];
}) {
  return (
    <section>
      <SectionHeader title="Подсказка" />
      <div className="flex flex-col gap-2 rounded-md border border-white/10 bg-white/[0.03] px-3 py-2.5">
        <div className="flex items-start gap-2 text-[13px] leading-5 text-text">
          <span aria-hidden="true" style={{ color: 'var(--color-accent-amber)' }}>
            ✦
          </span>
          <span>{hint}</span>
        </div>
        {sources.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {sources.map((source, index) => {
              let key: string;
              let label: string;
              let tooltip: string | undefined;
              if (source.kind === 'related_task') {
                key = `related-${source.task_id}-${index}`;
                label = source.full_id;
                tooltip = source.title || undefined;
              } else if (source.kind === 'comment') {
                key = `comment-${source.comment_id ?? index}`;
                label = 'Комментарий';
                tooltip = [source.author_type, source.source].filter(Boolean).join(' · ') || undefined;
              } else {
                key = `doc-${source.document_id}-${source.chunk_id ?? index}`;
                label = `${source.title || source.filename}${source.section ? ` · ${source.section}` : ''}`;
              }
              return (
                <span
                  key={key}
                  title={tooltip}
                  className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-text-muted"
                >
                  {label}
                </span>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
});

const TagsSection = memo(function TagsSection({
  tags,
  isView,
  onChange,
}: {
  tags: string[];
  isView: boolean;
  onChange: (tags: string[]) => void;
}) {
  const [draft, setDraft] = useState('');

  const commit = () => {
    if (!draft.trim()) return;
    onChange(addTaskTags(tags, draft));
    setDraft('');
  };

  return (
    <section>
      <SectionHeader title="Теги" />
      <div className="flex flex-wrap items-center gap-2">
        {tags.map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[12px] text-text"
          >
            #{tag}
            {!isView && (
              <button
                type="button"
                aria-label={`Удалить тег ${tag}`}
                onClick={() => onChange(tags.filter((t) => t !== tag))}
                className="text-[14px] leading-none text-text-muted"
              >
                ×
              </button>
            )}
          </span>
        ))}
        {tags.length === 0 && isView && (
          <span className="text-[13px] text-text-muted">Без тегов</span>
        )}
      </div>
      {!isView && (
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              commit();
            }
          }}
          onBlur={commit}
          placeholder="Добавить тег и Enter"
          maxLength={64}
          className="mt-2 w-full rounded-md border border-white/10 bg-white/[0.04] px-3 py-2 text-[14px] text-text outline-none placeholder:text-text-muted"
        />
      )}
    </section>
  );
});

const CostSection = memo(function CostSection({
  storyPoints,
  cognitiveWeight,
  isView,
  evaluation,
  onStoryPointsChange,
  onCognitiveWeightChange,
}: {
  storyPoints: number;
  cognitiveWeight: number;
  isView: boolean;
  evaluation: EvaluationConfig;
  onStoryPointsChange: (v: number) => void;
  onCognitiveWeightChange: (v: number) => void;
}) {
  const storyPointValues = evaluation.storyPointValues.includes(storyPoints)
    ? evaluation.storyPointValues
    : [...evaluation.storyPointValues, storyPoints].sort((a, b) => a - b);

  if (!evaluation.storyPointsEnabled && !evaluation.cognitiveWeightEnabled) return null;
  return (
    <section>
      <SectionHeader title="Стоимость" />
      <div className="flex flex-col gap-3">
        {evaluation.storyPointsEnabled && (
          <Stepper
            value={storyPoints}
            unitLabel={(n) => storyPointCostLabel(n, evaluation.hoursPerSp as StoryPointHours) ?? `${n} SP`}
            values={storyPointValues}
            onChange={onStoryPointsChange}
            borderGradient={['var(--color-grad-add-from)', 'var(--color-grad-add-to)']}
            disabled={isView}
          />
        )}
        {evaluation.cognitiveWeightEnabled && (
          <Stepper
            value={cognitiveWeight}
            unitLabel={(n) => `${n} CW`}
            min={0}
            max={3}
            values={COGNITIVE_WEIGHT_VALUES}
            onChange={onCognitiveWeightChange}
            borderGradient={['var(--color-grad-add-from)', 'var(--color-grad-add-to)']}
            disabled={isView}
          />
        )}
      </div>
    </section>
  );
});

const ResponsibilitySection = memo(function ResponsibilitySection({
  task,
  workers,
  assigneeWorker,
  reviewerWorker,
  isView,
  onOpenAssignee,
  onOpenReviewer,
  onClaim,
  canClaim = false,
  claimBusy = false,
}: {
  task?: Partial<TaskEntity> | null;
  workers: WorkerCardData[];
  assigneeWorker?: WorkerCardData;
  reviewerWorker?: WorkerCardData;
  isView: boolean;
  onOpenAssignee: () => void;
  onOpenReviewer: () => void;
  onClaim?: () => void;
  canClaim?: boolean;
  claimBusy?: boolean;
}) {
  const creatorWorker = task?.created_by
    ? workers.find((w) => w.id === task.created_by) ??
      workers.find((w) => w.displayName === task.created_by)
    : undefined;

  return (
    <section>
      <SectionHeader title="Ответственность" />
      <div className="flex flex-col gap-3">
        {creatorWorker && (
          <ParticipantCard
            id={creatorWorker.id}
            displayName={creatorWorker.displayName}
            avatarUrl={creatorWorker.avatarUrl}
            role="Постановщик"
          />
        )}

        {assigneeWorker && (
          <ParticipantCard
            id={assigneeWorker.id}
            displayName={assigneeWorker.displayName}
            avatarUrl={assigneeWorker.avatarUrl}
            role="Исполнитель"
          />
        )}

        {reviewerWorker && (
          <ParticipantCard
            id={reviewerWorker.id}
            displayName={reviewerWorker.displayName}
            avatarUrl={reviewerWorker.avatarUrl}
            role="Проверяющий"
          />
        )}

        {canClaim && onClaim && (
          <Button
            variant="outline"
            onClick={onClaim}
            disabled={claimBusy}
            className="w-full"
          >
            {claimBusy ? 'Назначение...' : 'Взять в работу'}
          </Button>
        )}

        {!isView && (
          <>
            <Button variant="outline" onClick={onOpenAssignee} className="w-full">
              {assigneeWorker ? 'Сменить исполнителя' : 'Добавить исполнителя'}
            </Button>
            <Button variant="outline" onClick={onOpenReviewer} className="w-full">
              {reviewerWorker ? 'Сменить проверяющего' : 'Добавить проверяющего'}
            </Button>
          </>
        )}
      </div>
    </section>
  );
});

const ExtraContextSection = memo(function ExtraContextSection({
  linksEnabled,
  links,
  isView,
  onLinksEnabledChange,
  onLinksChange,
}: {
  linksEnabled: boolean;
  links: ExternalLink[];
  isView: boolean;
  onLinksEnabledChange: (v: boolean) => void;
  onLinksChange: (links: ExternalLink[]) => void;
}) {
  // В просмотре пустой или выключенный блок не показываем вовсе. «Дополнительный
  // контекст» внутри — это одна карточка с тумблером «Внешние ссылки» и текстом;
  // при linksEnabled=false её содержимое свёрнуто в max-h-0, но заголовок и
  // карточка остаются. В read-режиме это чистый шум.
  if (isView && (!linksEnabled || links.length === 0)) return null;

  return (
    <section>
      <SectionHeader title="Дополнительный контекст" />
      <div className="flex flex-col gap-3">
        <ExternalLinksCard
          enabled={linksEnabled}
          onEnabledChange={onLinksEnabledChange}
          links={links}
          onLinksChange={onLinksChange}
          disabled={isView}
          readOnly={isView}
        />
      </div>
    </section>
  );
});

const FilesSection = memo(function FilesSection({
  attachments,
  attachmentsLoading,
  attachmentsErrorText,
  uploading,
  uploadCount,
  uploadTotal,
  deletingId,
  downloadingId,
  isView,
  attachLimitReached,
  fileInputRef,
  onAttachClick,
  onDelete,
  onDownload,
  onFileChange,
}: {
  attachments: TaskAttachment[];
  attachmentsLoading: boolean;
  attachmentsErrorText: string | null;
  uploading: boolean;
  uploadCount: number;
  uploadTotal: number;
  deletingId: string | null;
  downloadingId: string | null;
  isView: boolean;
  attachLimitReached: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onAttachClick: () => void;
  onDelete: (id: string) => void;
  onDownload: (a: TaskAttachment) => void;
  onFileChange: (files: FileList | null) => void;
}) {
  // Пока файлы грузятся, секция нужна — иначе лэйаут прыгнет после ответа.
  // Пустая в просмотре — нет: заголовок «Файлы» без единого файла только шумит.
  // При ошибке загрузки НЕ прячем: текст ошибки рисуется внутри этой секции, и
  // условие выше проглотало бы его — список молча выглядел бы пустым.
  // В просмотре не показываем временную секцию «Загрузка файлов…»: если файлов
  // нет, она исчезает после ответа и шторка прыгает по высоте. Секция появится
  // только когда файлы реально есть (или с ошибкой загрузки).
  if (isView && (attachmentsLoading || attachments.length === 0) && !attachmentsErrorText) {
    return null;
  }

  return (
    <section>
      <SectionHeader title="Файлы" />
      <Card>
        <div className="flex flex-col gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".png,.jpg,.jpeg,.webp,.gif,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt,.md,.zip,.ogg,.mp3"
            hidden
            onChange={(e) => {
              onFileChange(e.target.files);
              e.target.value = '';
            }}
          />

          {attachmentsLoading && attachments.length === 0 && (
            <div className="flex items-center gap-2 py-2 text-[13px] text-text-muted">
              <Loader2 className="h-4 w-4 animate-spin" />
              Загрузка файлов…
            </div>
          )}

          {attachments.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {attachments.map((a) => {
                const isDeleting = deletingId === a.id;
                const isDownloading = downloadingId === a.id;
                return (
                  <li key={a.id}>
                    <NotchedPanel
                      corner="field"
                      fill="var(--color-surface)"
                      className="h-11"
                      contentClassName="flex h-full w-full items-center justify-between px-4 gap-2"
                    >
                      {isDeleting ? (
                        <span className="flex items-center gap-2 text-[13px] text-text-muted">
                          <Loader2 className="h-4 w-4 animate-spin" />
                          Удаление…
                        </span>
                      ) : (
                        <>
                          <span className="flex min-w-0 items-center gap-2 text-[13px]">
                            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                            <button
                              type="button"
                              disabled={isDownloading}
                              onClick={() => onDownload(a)}
                              className="min-w-0 truncate text-left underline decoration-text-faint underline-offset-2 transition-colors hover:text-text-primary disabled:opacity-50"
                              aria-label={`Скачать ${a.filename}`}
                            >
                              {a.filename}
                            </button>
                            <span className="shrink-0 text-text-faint">
                              {formatBytes(a.size_bytes)}
                            </span>
                          </span>
                          {isView && (
                            <button
                              type="button"
                              disabled={isDownloading}
                              onClick={() => onDownload(a)}
                              className="shrink-0 rounded p-1 text-text-muted transition-colors hover:text-text-primary"
                              aria-label="Скачать файл"
                            >
                              {isDownloading ? (
                                <Loader2 className="h-4 w-4 animate-spin" />
                              ) : (
                                <Download className="h-4 w-4" />
                              )}
                            </button>
                          )}
                        </>
                      )}
                      {!isView && (
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => onDelete(a.id)}
                          className="shrink-0 rounded p-1 text-text-muted transition-colors hover:text-[var(--color-priority-red-text)]"
                          aria-label="Удалить файл"
                        >
                          {isDeleting ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <X className="h-4 w-4" />
                          )}
                        </button>
                      )}
                    </NotchedPanel>
                  </li>
                );
              })}
            </ul>
          )}

          {uploading && (
            <div className="rounded-lg bg-[var(--color-surface)] px-4 py-3">
              <div className="mb-1 flex items-center justify-between text-[13px]">
                <span className="text-text-muted">Загрузка…</span>
                <span className="text-text-faint">
                  {uploadCount}/{uploadTotal}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-surface-strong)]">
                <div
                  className="h-full rounded-full bg-[var(--color-accent-amber)] transition-all duration-300"
                  style={{
                    width: `${
                      uploadTotal > 0 ? Math.round((uploadCount / uploadTotal) * 100) : 0
                    }%`,
                  }}
                />
              </div>
            </div>
          )}

          {!isView && (
            <>
              <button
                type="button"
                disabled={uploading || attachLimitReached}
                onClick={onAttachClick}
                className="block h-10 w-full appearance-none border-0 bg-transparent p-0 text-left disabled:opacity-40"
              >
                <NotchedPanel
                  corner="field"
                  fill="var(--color-surface)"
                  className="h-full"
                  contentClassName="flex h-full w-full items-center justify-between px-4"
                >
                  <span className="truncate text-base text-text-faint">
                    {uploading
                      ? 'Загрузка…'
                      : attachLimitReached
                        ? 'Достигнут лимит файлов'
                        : attachments.length > 0
                          ? 'Добавить файлы'
                          : 'Выберите файл'}
                  </span>
                  <Upload className="h-[18px] w-[18px] shrink-0 text-text-muted" />
                </NotchedPanel>
              </button>

              <div className="flex items-start justify-between gap-3">
                <p className="flex-1 text-[13px] leading-[1.4] text-text-muted">
                  до {MAX_ATTACHMENTS} файлов, до 2 МБ каждый, 3 МБ суммарно
                </p>
                <CountBadge>
                  {attachments.length}/{MAX_ATTACHMENTS}
                </CountBadge>
              </div>
            </>
          )}

          {isView && !attachmentsLoading && attachments.length === 0 && (
            <p className="py-2 text-[13px] text-text-faint">Нет прикреплённых файлов</p>
          )}

          {attachmentsErrorText && (
            <div className="flex items-center gap-1.5 text-[12px] text-[var(--color-priority-red-text)]">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              {attachmentsErrorText}
            </div>
          )}
        </div>
      </Card>
    </section>
  );
});

/* ------------------------------------------------------------------ */
/*  Main component                                                     */
/* ------------------------------------------------------------------ */

export function TaskViewEdit({
  open,
  onClose,
  task,
  workers,
  mode = 'view',
  onSave,
  onDelete,
     onMoveTask,
  onReviewResolved,
  evaluation,
  currentUserId,
  availableTasks = [],
  onOpenTask,
  onBack,
  canGoBack = false,
  onTaskStateChange,
  onVersionConflict,
  initialTab = 'general',
  highlightSubtaskId = null,
  openSubtaskId = null,
  onSubtaskSheetClose,
  onSubtaskSubmitRequest,
  stacked = false,
  className = '',
}: TaskViewEditProps) {
  const [internalMode, setInternalMode] = useState<'view' | 'edit'>(mode);
  const isView = internalMode === 'view';
  const isEdit = internalMode === 'edit';
  const isNew = !task?.id;

  const [tab, setTab] = useState<'general' | 'comments'>('general');

  // Form state
  const [title, setTitle] = useState(task?.title ?? '');
  const [description, setDescription] = useState(task?.description ?? '');
  const [storyPoints, setStoryPoints] = useState(task?.story_points ?? 1);
  const [cognitiveWeight, setCognitiveWeight] = useState(task?.cognitive_weight ?? 1);
  const [deadline, setDeadline] = useState<Date | null>(
    task?.deadline ? new Date(task.deadline) : null,
  );
  const [tags, setTags] = useState<string[]>(normalizeTaskTags(task?.tags ?? []));
  const [linksEnabled, setLinksEnabled] = useState(false);
  const [links, setLinks] = useState<ExternalLink[]>([]);

  // FILE-05: файлы задачи — манифест через React Query (изоляция по queryKey per task,
  // устраняет гонку «файлы задачи A показаны в шторке задачи B»).
  // Кэш = единственный источник истины: upload/delete обновляют setQueryData, после каскада — invalidate.
  const queryClient = useQueryClient();
  // Мемоизированный ключ: стабильная идентичность → useCallback-хендлеры ниже
  // не пересоздаются на каждый рендер → memo(FilesSection) работает.
  const attachmentsQueryKey = useMemo(() => ['task-attachments', task?.id] as const, [task?.id]);
  const {
    data: attachments = [],
    isPending: attachmentsLoading,
    error: attachmentsQueryError,
  } = useQuery({
    queryKey: attachmentsQueryKey,
    queryFn: () => getTaskAttachments(task?.id ?? ''),
    enabled: open && !!task?.id,
    staleTime: 60_000,
    gcTime: 30 * 60_000,
  });
  // Ошибки действий (upload/delete/download) поверх ошибки самого запроса
  const [attachmentsError, setAttachmentsError] = useState<string | null>(null);
  const attachmentsErrorText =
    attachmentsError ??
    (attachmentsQueryError instanceof Error ? attachmentsQueryError.message : null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  // Прогресс, удаление и скачивание (паттерн DocumentsCard)
  const [uploading, setUploading] = useState(false);
  const [uploadCount, setUploadCount] = useState(0);
  const [uploadTotal, setUploadTotal] = useState(0);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  // Assignment
  const [assignedTo, setAssignedTo] = useState<string | null>(task?.assigned_to ?? null);
  const [reviewerId, setReviewerId] = useState<string | null>(task?.reviewer_id ?? null);

  const [assigneeSheetOpen, setAssigneeSheetOpen] = useState(false);
  const [reviewerSheetOpen, setReviewerSheetOpen] = useState(false);

  const currentTaskColumn = task?.column ?? 'backlog';
  const [moveSheetOpen, setMoveSheetOpen] = useState(false);
  const [moveTargetColumn, setMoveTargetColumn] = useState<string>(currentTaskColumn);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // ONIT-91: ожидаемая версия для CAS. Обычно task.version, но после 409
  // сервер возвращает актуальную current_version — сохраняем её, чтобы
  // повторное сохранение (черновик не теряем) прошло по свежей версии.
  const expectedVersionRef = useRef<number | undefined>(task?.version);
  useEffect(() => {
    expectedVersionRef.current = task?.version;
  }, [task?.id, task?.version]);
  const [isDateSheetOpen, setIsDateSheetOpen] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Синхронизация формы ДО отрисовки (React-паттерн «adjust state on prop
  // change»): иначе при первом открытии задачи шторка успевает показать кадр
  // с пустыми/старыми полями, а эффект заполняет их уже после paint — это и
  // выглядит как рывок. setState во время рендера вызывает немедленный
  // повторный рендер до коммита в DOM.
  const [syncedTask, setSyncedTask] = useState<Partial<TaskEntity> | null | undefined>(task);
  if (task !== syncedTask) {
    setSyncedTask(task);
    if (task) {
      setTitle(task.title ?? '');
      setDescription(task.description ?? '');
      setStoryPoints(task.story_points ?? 1);
      setCognitiveWeight(task.cognitive_weight ?? 1);
      setDeadline(task.deadline ? new Date(task.deadline) : null);
      setTags(normalizeTaskTags(task.tags ?? []));
      setAssignedTo(task.assigned_to ?? null);
      setReviewerId(task.reviewer_id ?? null);
      // Внешние ссылки: инициализируем из metadata (как в настройках доски —
      // если ссылки есть, блок открыт включённым)
      const rawLinks = task.metadata?.external_links;
      const taskLinks = Array.isArray(rawLinks) ? (rawLinks as ExternalLink[]) : [];
      setLinks(taskLinks);
      setLinksEnabled(taskLinks.length > 0);
    }
  }
  const [syncedOpen, setSyncedOpen] = useState(open);
  const [syncedMode, setSyncedMode] = useState(mode);
  const [syncedInitialTab, setSyncedInitialTab] = useState(initialTab);
  if (open !== syncedOpen || mode !== syncedMode || initialTab !== syncedInitialTab) {
    setSyncedOpen(open);
    setSyncedMode(mode);
    setSyncedInitialTab(initialTab);
    if (open) {
      setInternalMode(mode);
      setTab(initialTab);
      setError(null);
      setShowDeleteConfirm(false);
      setAttachmentsError(null);
    }
  }

  useEffect(() => {
    if (!open) return;
    setMoveTargetColumn(task?.column ?? 'backlog');
  }, [open, task?.column, task?.id]);

  /* ---------- Stable callbacks ---------- */

  const handleTitleChange = useCallback((v: string) => setTitle(v), []);
  const handleDescriptionChange = useCallback((v: string) => setDescription(v), []);

  const handleStoryPointsChange = useCallback((v: number) => setStoryPoints(v), []);
  const handleCognitiveWeightChange = useCallback((v: number) => setCognitiveWeight(v), []);
  const handleOpenDate = useCallback(() => setIsDateSheetOpen(true), []);
  const handleLinksEnabledChange = useCallback((v: boolean) => setLinksEnabled(v), []);
  const handleLinksChange = useCallback((next: ExternalLink[]) => setLinks(next), []);

  const handleOpenAssignee = useCallback(() => setAssigneeSheetOpen(true), []);
  const handleOpenReviewer = useCallback(() => setReviewerSheetOpen(true), []);

  // TASK-PERM: self-claim — участник доски берёт задачу из backlog на себя.
  // Ровно тот PATCH, который сервер разрешает при canClaim (assigned_to →
  // свой worker и ничего больше). Отдельный «взять в работу» нужен потому,
  // что кнопка «Редактировать» скрыта без canEdit, а кнопки назначения
  // доступны только в edit-режиме — иначе member не мог взять задачу вообще.
  const [claimBusy, setClaimBusy] = useState(false);
  const handleClaim = useCallback(async () => {
    if (!task?.id || !currentUserId) return;
    setClaimBusy(true);
    setError(null);
    const res = await patchTask(task.id, {
      assigned_to: currentUserId,
      expected_version: expectedVersionRef.current,
    });
    if (!res.task) {
      if (res.code === 'version_conflict') {
        if (typeof res.current_version === 'number') {
          expectedVersionRef.current = res.current_version;
        }
        onVersionConflict?.();
      }
      setError(res.error ?? 'Не удалось взять задачу');
    } else {
      onReviewResolved?.(res.task);
    }
    setClaimBusy(false);
  }, [task, currentUserId, onReviewResolved, onVersionConflict]);

  const handleAttachClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleAttachFiles = useCallback(
    async (files: FileList | null) => {
      if (!files || !task?.id) return;

      const taskId = task.id;
      const all = Array.from(files);
      const remaining = Math.max(0, MAX_ATTACHMENTS - attachments.length);
      const list = all.slice(0, remaining);

      if (list.length === 0) {
        setAttachmentsError(`Достигнут лимит ${MAX_ATTACHMENTS} файлов`);
        return;
      }

      setUploading(true);
      setUploadCount(0);
      setUploadTotal(list.length);
      setAttachmentsError(null);

      let lastError: string | null = null;
      for (let i = 0; i < list.length; i++) {
        const res = await uploadTaskAttachments(taskId, [list[i]]);
        if (res.error) {
          lastError = res.error;
        } else if (res.attachments.length > 0) {
          queryClient.setQueryData<TaskAttachment[]>(attachmentsQueryKey, (prev = []) => [
            ...prev,
            ...res.attachments,
          ]);
        }
        setUploadCount(i + 1);
      }

      setUploading(false);
      queryClient.invalidateQueries({ queryKey: attachmentsQueryKey });

      if (all.length > remaining) {
        setAttachmentsError(
          `Прикреплено ${list.length} из ${all.length} — лимит ${MAX_ATTACHMENTS} файлов`,
        );
      } else if (lastError) {
        setAttachmentsError(lastError);
      }
    },
    [task?.id, attachments.length, queryClient, attachmentsQueryKey],
  );

  const handleDeleteAttachment = useCallback(
    async (attachmentId: string) => {
      if (!task?.id || deletingId) return;
      setDeletingId(attachmentId);
      const res = await deleteTaskAttachment(task.id, attachmentId);
      if (res.success) {
        queryClient.setQueryData<TaskAttachment[]>(attachmentsQueryKey, (prev = []) =>
          prev.filter((a) => a.id !== attachmentId),
        );
        setAttachmentsError(null);
      } else {
        setAttachmentsError(res.error ?? null);
      }
      setDeletingId(null);
    },
    [task?.id, deletingId, queryClient, attachmentsQueryKey],
  );

  const handleDownloadAttachment = useCallback(
    async (attachment: TaskAttachment) => {
      if (!task?.id || downloadingId) return;
      setDownloadingId(attachment.id);
      setAttachmentsError(null);
      try {
        const url = await signTaskAttachment(task.id, attachment.id);

        const tg = (
          window as {
            Telegram?: {
              WebApp?: {
                downloadFile?: (
                  params: { url: string; file_name: string },
                  callback?: (accepted: boolean) => void,
                ) => void;
              };
            };
          }
        ).Telegram?.WebApp;

        if (typeof tg?.downloadFile === 'function') {
          let downloadFileFailed = false;
          const accepted = await new Promise<boolean>((resolve) => {
            try {
              tg.downloadFile!({ url, file_name: attachment.filename }, (ok) => resolve(!!ok));
            } catch {
              downloadFileFailed = true;
              resolve(false);
            }
          });
          // accepted=true → нативно скачано; callback(false) без исключения = пользователь
          // нажал «Отмена» → останавливаемся (не качаем повторно через blob).
          if (accepted) return;
          if (!downloadFileFailed) return;
        }

        try {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error('Не удалось получить файл');
          const blob = await resp.blob();
          const objUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = objUrl;
          a.download = attachment.filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(objUrl), 10_000);
          return;
        } catch {
          throw new Error('Скачивание недоступно на этом клиенте. Попробуйте на телефоне.');
        }
      } catch (err) {
        setAttachmentsError(err instanceof Error ? err.message : 'Не удалось открыть файл');
      } finally {
        setDownloadingId(null);
      }
    },
    [task?.id, downloadingId],
  );

  const handleMoveConfirm = useCallback(
    (targetColumn: string) => {
      if (!task?.id || !onMoveTask) return;
      onMoveTask(task.id, targetColumn);
      setMoveSheetOpen(false);
      onClose();
    },
    [task, onMoveTask, onClose],
  );

  const handleSave = useCallback(async () => {
    if (!title.trim()) {
      setError('Название обязательно');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      // P1-1: клиент шлёт только своё поле; серверные ключи metadata
      // сохраняет сервер (merge), клиенту они не принадлежат.
      const metadata: Record<string, unknown> = {
        external_links: linksEnabled ? links : [],
      };

      if (isNew) {
        const result = await createTask({
          title: title.trim(),
          description: description || undefined,
          column: 'backlog',
          story_points: evaluation.storyPointsEnabled && storyPoints !== task?.story_points ? storyPoints : undefined,
          cognitive_weight: evaluation.cognitiveWeightEnabled ? cognitiveWeight : undefined,
          deadline: deadline ? deadline.toISOString() : undefined,
          tags,
          metadata,
        });
        if (result.error) {
          setError(result.error);
          return;
        }
        if (result.task) {
          onSave?.(result.task);
          onClose();
        }
      } else if (task?.id) {
        // SUB-01: снятый срок обязан уйти как `null`, а не `undefined` —
        // `undefined` выбрасывается ещё на JSON.stringify, и серрок его просто
        // не видел: «срок можно снять» в UI было ложью. Шлём null только если
        // срок ДОЛЖЕН БЫЛ быть и его сняли, иначе задача без срока начала бы
        // лишний раз писать `deadline: null` при каждом сохранении.
        //
        // `description` остаётся на `|| undefined`: снятие описания владелец
        // оставил как есть (2026-10-01).
        const deadlinePatch = deadline
          ? deadline.toISOString()
          : task.deadline
            ? null
            : undefined;

        const patch: Parameters<typeof patchTask>[1] = {
          title: title.trim(),
          description: description || undefined,
          story_points: evaluation.storyPointsEnabled && storyPoints !== task?.story_points ? storyPoints : undefined,
          cognitive_weight: evaluation.cognitiveWeightEnabled ? cognitiveWeight : undefined,
          deadline: deadlinePatch,
          tags,
          metadata,
          expected_version: expectedVersionRef.current,
        };
        if (assignedTo !== task.assigned_to) {
          patch.assigned_to = assignedTo;
        }
        if (reviewerId !== task.reviewer_id) {
          patch.reviewer_id = reviewerId;
        }
        const result = await patchTask(task.id, patch);
        if (result.task) {
          onSave?.(result.task);
          onClose();
        } else {
          if (result.code === 'version_conflict') {
            if (typeof result.current_version === 'number') {
              expectedVersionRef.current = result.current_version;
            }
            onVersionConflict?.();
          }
          setError(result.error ?? 'Не удалось сохранить задачу');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка сохранения');
    } finally {
      setLoading(false);
    }
  }, [
    title,
    description,
    storyPoints,
    cognitiveWeight,
    evaluation.storyPointsEnabled,
    evaluation.cognitiveWeightEnabled,
    deadline,
    tags,
    linksEnabled,
    links,
    isNew,
    task,
    assignedTo,
    reviewerId,
    onSave,
    onClose,
    onVersionConflict,
  ]);

  const handleDeleteTask = useCallback(async () => {
    if (!task?.id) return;
    setDeleting(true);
    setShowDeleteConfirm(false);
    try {
      const result = await deleteTask(task.id);
      if (result.error) {
        setError(result.error);
        return;
      }
      onDelete?.(task.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка удаления');
    } finally {
      setDeleting(false);
    }
  }, [task?.id, onDelete, onClose]);

  /* ---------- Derived ---------- */

  const findWorker = useCallback(
    (id: string | null): WorkerCardData | undefined => {
      if (!id) return undefined;
      return workers.find((w) => w.id === id);
    },
    [workers],
  );

  const assigneeWorker = findWorker(assignedTo);
  const reviewerWorker = findWorker(reviewerId);
  const currentUserRole = currentUserId
    ? workers.find((worker) => worker.id === currentUserId)?.role ?? null
    : null;

  // TASK-PERM: права на запись в эту задачу (автор / исполнитель / owner+admin).
  // Тот же чистый модуль getTaskPermission, что использует Route Handler, поэтому
  // кнопки «Переместить»/«Редактировать»/«Удалить задачу» не обещают действий,
  // которые сервер отклонит 403.
  const taskPermission = getTaskPermission(
    task
      ? {
          created_by: task.created_by ?? null,
          assigned_to: task.assigned_to ?? null,
          column: task.column ?? 'backlog',
        }
      : null,
    { workerId: currentUserId, role: currentUserRole },
  );

  // REV-02: назначенный ревьюер блокирует перенос в «Сделано» — мимо него
  // согласование не берётся. Тем же предикатом, что handleMoveTask и Route
  // Handler, иначе кнопка обещает то, что сервер отклонит.
  const doneColumnBlocked =
    task != null &&
    isReviewBypassBlocked(
      { reviewer_id: task.reviewer_id ?? null },
      { workerId: currentUserId, role: currentUserRole },
    );

  const availableForAssignee = workers.filter((w) => w.id !== reviewerId);
  const availableForReviewer = workers.filter(
    (w) => w.id !== assignedTo && w.type !== 'agent',
  );

    const attachLimitReached = attachments.length >= MAX_ATTACHMENTS;

  // REV-01: префилл «Что сделано» из последней сдачи для review-решения.
  const { data: latestSubmissionData } = useQuery({
    queryKey: ['task-submission-latest', task?.id],
        queryFn: () => getLatestTaskSubmission(task!.id!),
    enabled: !!(open && task?.id && task?.column === 'review' && isView),
    staleTime: 30_000,
  });
  const latestSubmission = latestSubmissionData?.submission ?? null;
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [stopLoading, setStopLoading] = useState(false);

  // ONIT-86/87: остановить выполнение агента по этой задаче (ops_cancel).
  const handleStopAgent = useCallback(async () => {
    if (!task?.id) return;
    setStopLoading(true);
    setError(null);
    try {
      const res = await stopTaskAgent(task.id);
      if (res.error) {
        setError(res.error);
        return;
      }
      if (res.task) onSave?.(res.task);
      onClose();
    } finally {
      setStopLoading(false);
    }
  }, [task, onSave, onClose]);

  const handleApprove = useCallback(async () => {
    if (!task?.id) return;
    setReviewLoading(true);
    setReviewError(null);
    const res = await reviewTask(task.id, {
      action: 'approve',
      expected_version: task.version ?? undefined,
    });
    if ('error' in res) setReviewError(res.error);
    else onReviewResolved?.(res.task);
    setReviewLoading(false);
  }, [task, onReviewResolved]);

  const handleFix = useCallback(async (reason: string) => {
    if (!task?.id) return;
    setReviewLoading(true);
    setReviewError(null);
    const res = await reviewTask(task.id, {
      action: 'fix',
      reason,
      expected_version: task.version ?? undefined,
    });
    if ('error' in res) setReviewError(res.error);
    else onReviewResolved?.(res.task);
    setReviewLoading(false);
  }, [task, onReviewResolved]);

  /* ---------- Delete confirm modal (portal) ---------- */

  const deleteConfirmModal =
    showDeleteConfirm &&
    typeof document !== 'undefined' &&
    createPortal(
      <div
        className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center px-4 pb-6 sm:pb-4"
        style={{ backgroundColor: 'rgba(0, 0, 0, 0.7)' }}
        onClick={() => {
          if (!deleting) setShowDeleteConfirm(false);
        }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-task-title"
      >
        <div
          className="w-full max-w-sm rounded-2xl p-6"
          style={{ backgroundColor: '#1A1A1A' }}
          onClick={(e) => e.stopPropagation()}
        >
          <p
            id="delete-task-title"
            className="mb-2 text-center text-lg font-semibold"
            style={{ color: '#FAFAFA' }}
          >
            Удалить задачу?
          </p>
          <p className="mb-6 text-center text-sm" style={{ color: '#8B8B8B' }}>
            Все связанные данные будут удалены без возможности восстановления.
          </p>
          <div className="flex flex-col gap-3">
            <Button
              variant="solid"
              onClick={handleDeleteTask}
              disabled={deleting}
              fill="#EF4444"
              textColor="#FAFAFA"
            >
              {deleting ? 'Удаление...' : 'Удалить задачу'}
            </Button>
            <Button
              variant="outline"
              onClick={() => setShowDeleteConfirm(false)}
              disabled={deleting}
              style={{ borderColor: '#333', color: '#8B8B8B' }}
            >
              Отмена
            </Button>
          </div>
        </div>
      </div>,
      document.body,
    );

  /* ---------- Render ---------- */

  return (
    <>
      <BottomSheet
        open={open}
        onClose={onClose}
        stacked={stacked}
      >
        <div
          className={`flex flex-col gap-6 px-4 pb-6 ${className}`}
          aria-label={isView ? 'Просмотр задачи' : 'Редактирование задачи'}
          style={{
            // Вкладка «Комментарии» — чат: контент занимает ровно доступную
            // высоту шторки, поэтому лента (h-full) растягивается, а composer
            // прижат к нижней кромке (вместо прежних произвольных h-[60vh]).
            // Вкладка «Общее» высоту не задаёт — панель шторки скроллится как
            // раньше, а Segments-шапка липнет сверху.
            ...(tab === 'comments' && task?.id ? { height: SHEET_CONTENT_MAX_HEIGHT } : null),
          }}
        >
          {canGoBack && onBack && (
            <button
              type="button"
              onClick={onBack}
              className="mb-3 flex items-center gap-1 self-start text-[13px] font-medium text-text-muted transition-colors hover:text-text"
              aria-label="Вернуться к предыдущей связанной задаче"
            >
              <ChevronLeft className="h-4 w-4" /> Назад
            </button>
          )}
          {/* Segments — статичная шапка: sticky внутри скроллящейся панели, на
              своём стартовом месте (top = chrome drag handle), непрозрачный
              standard surface, чтобы контент проходил под ней. pb-6 + -mb-6:
              воздух gap-6 контейнера становится частью шапки (отступ под
              Segments) и не «съезжает» при скролле. */}
          <div
            className="sticky z-10 -mx-4 -mb-6 bg-[var(--color-surface)] px-4 pb-6"
            style={{ top: SHEET_CHROME_HEIGHT_PX }}
          >
            <Segments
              value={tab}
              onChange={(v) => setTab(v)}
              disabled={isEdit}
              options={[
                { value: 'general', label: 'Общее' },
                { value: 'comments', label: 'Комментарии' },
              ]}
            />
          </div>

          {tab === 'comments' && task?.id && (
            /* flex-col: панель комментариев обязана растянуться на всю ширину
               шторки. В строке (flex-row) единственный ребёнок получает ширину
               по контенту (shrink-to-fit) → лента и composer прижимались
               к левому краю. */
            <div className="flex min-h-0 flex-1 flex-col">
              <TaskCommentsPanel
                taskId={task.id}
                workers={workers.map((w) => ({
                  id: w.id,
                  avatarUrl: w.avatarUrl,
                  displayName: w.displayName,
                  type: w.type,
                }))}
                currentUserId={currentUserId}
              />
            </div>
          )}

          {tab === 'general' && (
            <>
              <KeyContextSection
                title={title}
                description={description}
                deadline={deadline}
                isView={isView}
                onTitleChange={handleTitleChange}
                onDescriptionChange={handleDescriptionChange}
                onOpenDate={handleOpenDate}
              />

              {isView && task?.ai_hint && (
                <AiHintSection hint={task.ai_hint} sources={task.hint_sources ?? []} />
              )}

              <TagsSection tags={tags} isView={isView} onChange={setTags} />

              <CostSection
                storyPoints={storyPoints}
                cognitiveWeight={cognitiveWeight}
                isView={isView}
                evaluation={evaluation}
                onStoryPointsChange={handleStoryPointsChange}
                onCognitiveWeightChange={handleCognitiveWeightChange}
              />

              <ResponsibilitySection
                task={task}
                workers={workers}
                assigneeWorker={assigneeWorker}
                reviewerWorker={reviewerWorker}
                isView={isView}
                onOpenAssignee={handleOpenAssignee}
                onOpenReviewer={handleOpenReviewer}
                onClaim={handleClaim}
                canClaim={taskPermission.canClaim}
                claimBusy={claimBusy}
              />

              {/* SUB-01: тоггл «Чеклист задачи» заменён блоком подзадач.
                  Чеклист был заглушкой без бэкенда, а подзадачи — реальная
                  функция; держать оба переключателя значило бы предлагать
                  несуществующую возможность. */}
              {!isNew && task.id && (
                <SubtasksSection
                  task={task as TaskEntity}
                  workers={workers}
                  canEdit={taskPermission.canEdit}
                  isView={isView}
                  currentUserId={currentUserId}
                  currentUserRole={currentUserRole}
                  highlightSubtaskId={highlightSubtaskId}
                  openSubtaskId={openSubtaskId}
                  onSubtaskSheetClose={onSubtaskSheetClose}
                  onSubtaskSubmitRequest={onSubtaskSubmitRequest}
                />
              )}

              <ExtraContextSection
                linksEnabled={linksEnabled}
                links={links}
                isView={isView}
                onLinksEnabledChange={handleLinksEnabledChange}
                onLinksChange={handleLinksChange}
              />

              {!isNew && task.id && (
                <RelatedTasksSection
                  task={task as TaskEntity}
                  availableTasks={availableTasks}
                  onOpenTask={(taskId) => onOpenTask?.(taskId)}
                  onTaskStateChange={(state) => onTaskStateChange?.(state)}
                  editable={isEdit}
                  isView={isView}
                />
              )}

              {!isNew && (
                <FilesSection
                  attachments={attachments}
                  attachmentsLoading={attachmentsLoading}
                  attachmentsErrorText={attachmentsErrorText}
                  uploading={uploading}
                  uploadCount={uploadCount}
                  uploadTotal={uploadTotal}
                  deletingId={deletingId}
                  downloadingId={downloadingId}
                  isView={isView}
                  attachLimitReached={attachLimitReached}
                  fileInputRef={fileInputRef}
                  onAttachClick={handleAttachClick}
                  onDelete={handleDeleteAttachment}
                  onDownload={handleDownloadAttachment}
                  onFileChange={handleAttachFiles}
                />
              )}
            </>
          )}

          {tab === 'general' && error && (
            <div
              className="px-3 py-2 rounded text-sm"
              style={{
                backgroundColor: 'rgba(239, 68, 68, 0.1)',
                color: 'var(--color-priority-red-text)',
                border: '1px solid var(--color-priority-red-border)',
                borderRadius: 'var(--radius-flowboard-section)',
              }}
              role="alert"
            >
              {error}
            </div>
          )}

                    {/* REV-01: решение ревьюера (approve/fix) для задач в review */}
          {tab === 'general' && task?.column === 'review' && isView && (
            <ReviewDecisionBlock
              task={(task ?? null) as TaskEntity}
              currentUserId={currentUserId}
              currentUserRole={currentUserRole}
              latestSubmission={latestSubmission}
              loading={reviewLoading}
              error={reviewError}
              onApprove={handleApprove}
              onFix={handleFix}
            />
          )}

          {tab === 'general' && isView && !isNew && taskPermission.canEdit && (
            <div className="mt-2 flex flex-col gap-2">
              {task?.column === 'in_progress' && assigneeWorker?.type === 'agent' && (
                <Button
                  variant="solid"
                  onClick={handleStopAgent}
                  disabled={stopLoading}
                  fill="#EF4444"
                  textColor="#FAFAFA"
                  className="w-full"
                >
                  {stopLoading ? 'Остановка...' : 'Остановить'}
                </Button>
              )}
              <Button
                variant="solid"
                onClick={() => {
                  setMoveTargetColumn(task?.column ?? 'backlog');
                  setMoveSheetOpen(true);
                }}
                className="w-full"
              >
                Переместить
              </Button>
              <NotchedPanel
                corner="action"
                notch={8}
                borderWidth={1.5}
                borderGradient={[
                  'var(--color-grad-add-from)',
                  'var(--color-grad-add-to)',
                ]}
                fill="var(--color-bg)"
                className="h-10 w-full"
                contentClassName="h-full w-full"
              >
                <button
                  type="button"
                  onClick={() => setInternalMode('edit')}
                  className="flex h-full w-full items-center justify-center text-[15px] font-semibold text-text"
                >
                  Редактировать
                </button>
              </NotchedPanel>
            </div>
          )}

          {tab === 'general' && isEdit && (
            <div className="mt-2 flex flex-col gap-2">
              <Button
                onClick={handleSave}
                disabled={loading || !title.trim()}
                variant="solid"
                className="w-full"
              >
                {loading ? 'Сохранение...' : 'Сохранить'}
              </Button>
              {taskPermission.canDelete && (
                <Button
                  variant="solid"
                  onClick={() => setShowDeleteConfirm(true)}
                  disabled={loading || deleting}
                  fill="#EF4444"
                  textColor="#FAFAFA"
                >
                  Удалить задачу
                </Button>
              )}
            </div>
          )}

          <SingleDateSheet
            open={isDateSheetOpen}
            onClose={() => setIsDateSheetOpen(false)}
            date={deadline}
            onConfirm={(d: Date) => {
              setDeadline(d);
              setIsDateSheetOpen(false);
            }}
          />
        </div>
      </BottomSheet>

      {deleteConfirmModal}

      <WorkerSelectSheet
        open={assigneeSheetOpen}
        onClose={() => setAssigneeSheetOpen(false)}
        workers={availableForAssignee}
        selectedId={assignedTo}
        onSelect={(id) => {
          setAssignedTo(id);
          if (reviewerId === id) setReviewerId(null);
        }}
        title="Выберите исполнителя"
        stacked
        preflightEnabled
        assignmentTaskWeight={cognitiveWeight}
         showCognitiveLoad={evaluation.cognitiveWeightEnabled}
      />
      <WorkerSelectSheet
        open={reviewerSheetOpen}
        onClose={() => setReviewerSheetOpen(false)}
        workers={availableForReviewer}
        selectedId={reviewerId}
        onSelect={(id) => {
          setReviewerId(id);
          if (assignedTo === id) setAssignedTo(null);
        }}
        title="Выберите проверяющего"
        stacked
      />
      <MoveTaskSheet
        open={moveSheetOpen}
        onClose={() => setMoveSheetOpen(false)}
        task={task}
        currentColumn={currentTaskColumn}
        selectedColumn={moveTargetColumn}
        onSelect={setMoveTargetColumn}
        onConfirm={handleMoveConfirm}
        // REV-02: назначенный ревьюер — «Сделано» недоступно, кроме случая
        // самого ревьюера и owner/admin. Тот же предикат, что в handleMoveTask
        // и в Route Handler, чтобы подсказка в UI и запрет не расходились.
        disabledColumns={doneColumnBlocked ? ['done'] : []}
        disabledReason={REVIEW_BYPASS_BLOCKED}
      />
    </>
  );
}

