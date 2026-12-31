// card.ts — pure card builders for bot-notify (no Deno APIs).
// Extracted from index.ts so vitest can unit-test them in node-env.
// Deep-link base is injectable via CARD_CONFIG (index.ts syncs it from
// TELEGRAM_BOT_USERNAME env at startup).

export const CARD_CONFIG = {
  botUsername: 'onitaskbot',
  miniAppShortName: 'onitask',
};

// ============================================================================
// Unified task card (assignment template as base)
// ============================================================================

export type TaskCardData = {
  fullId: string;
  title: string;
  description?: string | null;
  column: string;
  isInbox: boolean;
  isBlocked: boolean;
  priority: 'high' | 'medium' | 'low' | 'critical' | null;
  dueDate: string | null;
  assigneeName: string | null;
  assignedByName: string | null;
  /** Проверяющий (display_name). Optional — omit to hide line; null → «—» (как у Постановщика). */
  reviewerName?: string | null;
  workspaceHandle: string;
  clarityScore: number | null;
  /**
   * SUB-01: подзадача. null/undefined = самостоятельная задача (поведение
   * прежнее). Заполняется для карточек подзадач, чтобы текст говорил
   * «подзадача», а ссылка вела в namespace `subtask_`.
   */
  subtask?: SubtaskRef | null;
  /** ONIT-71: данные контрольной точки из tasks.metadata.checkpoint. */
  checkpointMeta?: {
    summary?: string | null;
    report?: string | null;
    nextAction?: string | null;
    remainingSteps?: string[];
  } | null;
};

/** Родитель подзадачи в том виде, в каком он нужен карточке. */
export type SubtaskRef = {
  /** Порядковый номер подзадачи внутри родителя (1..10). */
  index: number | null;
  /** display-id родителя, напр. «ONI-42». Может быть null — не собрался. */
  parentFullId: string | null;
  /** Название родителя — без него подзадача висит в Telegram без контекста. */
  parentTitle: string | null;
};

export type NotifyContext =
  | 'assigned'
  | 'done'
  | 'done_approved'
  | 'review'
  | 'escalation'
  /** ONIT-71: промежуточный результат — ждёт решения человека. */
  | 'checkpoint'
  | 'escalation_resolved'
  | 'deadline'
  | 'deadline_overdue'
  | 'unblocked'
  | 'cascade'
  | 'handoff'
  /** DUP-01: возможный дубликат задачи (process_duplicate_check, §5.3). */
  | 'duplicate'
  /** ONIT-92: задача назначена на pull-агента, который её ещё не забрал. */
  | 'waiting_agent'
  /** ONIT-108: вопрос агента (escalation_reason=insufficient_context). */
  | 'question'
  /** 214: агент не справился (failed-прогон без эскалации/ретрая). */
  | 'failed'
  /** 214: задача остановлена человеком (dispatch_blocked). */
  | 'stopped';

export const STATUS_LABELS: Record<string, string> = {
  backlog: 'В очереди',
  in_progress: 'В работе',
  review: 'На проверке',
  done: 'Сделано',
};

export const PRIORITY_LABELS: Record<string, string> = {
  high: '🔴 Высокий приоритет',
  medium: '🟡 Средний приоритет',
  low: '🟢 Низкий приоритет',
  critical: '🔴 Критический приоритет',
};

const LOW_CLARITY_THRESHOLD = 0.55;

function formatDueDate(dueDate: string | null): string | null {
  if (!dueDate) return null;
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      day: 'numeric',
      month: 'long',
    }).format(new Date(dueDate));
  } catch {
    return dueDate;
  }
}

function truncateForTelegram(str: string, limit: number): string {
  return str.length > limit ? str.slice(0, limit) + '…' : str;
}

function isLowClarity(card: TaskCardData): boolean {
  return card.clarityScore != null && card.clarityScore < LOW_CLARITY_THRESHOLD;
}

/**
 * Человекочитаемый остаток/просрочка дедлайна (BOT-11):
 * ≥ 24 часов → дни с русской плюрализацией («~10 дней»), иначе часы («~5ч»).
 */
export function formatRemaining(hours: number): string {
  const abs = Math.abs(hours);
  if (abs >= 24) {
    const days = Math.round(abs / 24);
    return `~${days} ${pluralDaysRu(days)}`;
  }
  return `~${abs}ч`;
}

/** Русская плюрализация: 1 день / 2–4 дня / 5+ дней. */
export function pluralDaysRu(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'день';
  if ([2, 3, 4].includes(mod10) && ![12, 13, 14].includes(mod100)) return 'дня';
  return 'дней';
}

/** display_name → @username (Telegram auto-links) */
function formatPersonMention(name: string | null): string {
  if (!name) return '—';
  const clean = name.replace(/^@/, '').trim();
  if (!clean) return '—';
  return `@${escapeHtml(clean)}`;
}

export function renderTaskCardBody(
  card: TaskCardData,
  options?: { extraLines?: string[] }
): string {
  const extraLines = options?.extraLines ?? [];
  const status = card.isInbox
    ? 'Inbox'
    : STATUS_LABELS[card.column] ?? card.column;
  const title = escapeHtml(
    truncateForTelegram(card.title || 'Без названия', 120)
  );
  // SUB-01: у подзадачи содержание лежит и в title, и в description (одно
  // поле ввода «Что нужно сделать» пишется в оба). Без этой проверки карточка
  // печатала бы один и тот же текст дважды — жирной строкой и в blockquote.
  // Сравниваем сырые значения, до обрезки и экранирования.
  const rawTitle = card.title || '';
  const rawDescription = card.description?.trim() || '';
  const description =
    rawDescription && rawDescription !== rawTitle
      ? escapeHtml(rawDescription)
      : null;

  const lines: string[] = [];
  lines.push(`📋 <b>${title}</b>`);

  // SUB-01: подзадача без указания родителя висит в Telegram как «ONI-42-SUB-3»
  // без понятного контекста. Строка идёт сразу под заголовком — раньше названия.
  if (card.subtask) {
    const parentId = card.subtask.parentFullId
      ? escapeHtml(card.subtask.parentFullId)
      : null;
    const parentTitle = card.subtask.parentTitle?.trim()
      ? escapeHtml(truncateForTelegram(card.subtask.parentTitle, 60))
      : null;
    const label = [parentId, parentTitle].filter(Boolean).join(' — ');
    if (label) {
      const pos =
        card.subtask.index != null ? ` · подзадача ${card.subtask.index}` : ' · подзадача';
      lines.push(`🗂 <i>в задаче ${label}${escapeHtml(pos)}</i>`);
    }
  }

  if (description) {
    lines.push(`<blockquote>${description}</blockquote>`);
  }
  lines.push('');
  lines.push(`📍 ${status} · ${escapeHtml(card.workspaceHandle || '—')}`);
  lines.push(`👤 Исполнитель: ${formatPersonMention(card.assigneeName)}`);
  lines.push(`✍️ Постановщик: ${formatPersonMention(card.assignedByName)}`);
  // 🔍 Reviewer — only when field is present (undefined = hide, null = show "—")
  if (card.reviewerName !== undefined) {
    lines.push(`🔍 Проверяющий: ${formatPersonMention(card.reviewerName)}`);
  }

  const priority = card.priority ? PRIORITY_LABELS[card.priority] : null;
  const due = formatDueDate(card.dueDate);
  if (priority && due) {
    lines.push(`${priority} · ${due}`);
  } else if (priority) {
    lines.push(priority);
  } else if (due) {
    lines.push(`📅 ${due}`);
  }

  if (card.isBlocked) {
    lines.push('⛔ Заблокировано');
  }
  if (isLowClarity(card)) {
    lines.push('⚠️ Формулировка неточная — уточни в приложении');
  }

  for (const extra of extraLines) {
    if (extra) lines.push(extra);
  }

  return lines.join('\n');
}

export function buildHeader(
  context: NotifyContext,
  fullId: string,
  isSubtask = false,
): string {
  const id = escapeHtml(fullId);
  // SUB-01: подзадача — не самостоятельная единица работы, и называть её
  // «задачей» вводит в заблуждение: человек не понимает, что это пункт внутри
  // задачи. Слово подставляется в тех же местах, где стояло «Задача».
  const noun = isSubtask ? 'Подзадача' : 'Задача';
  // Родительный падеж для «Результат … согласован». Через toLowerCase() вышло бы
  // «подзадача» вместо «подзадачи» — согласование по-русски требует формы
  // отдельно, а не механики смены регистра.
  const nounGenitive = isSubtask ? 'подзадачи' : 'задачи';
  switch (context) {
    case 'assigned':
      return `📝 ${noun} <b>${id}</b> назначена на тебя`;
    case 'done':
      return `✅ ${noun} <b>${id}</b> выполнена`;
    case 'done_approved':
      return `✅ Результат ${nounGenitive} <b>${id}</b> согласован`;
    case 'review':
      return `🔎 ${noun} <b>${id}</b> ждет вашей проверки`;
    case 'escalation':
      return `🆘 Эскалация · <b>${id}</b>`;
    case 'checkpoint':
      return `⏸ Промежуточный итог · <b>${id}</b>`;
    case 'escalation_resolved':
      return `✅ Эскалация <b>${id}</b> снята`;
    case 'deadline':
      return `📅 Дедлайн скоро · <b>${id}</b>`;
    case 'deadline_overdue':
      return `🔴 Дедлайн пропущен · <b>${id}</b>`;
    case 'unblocked':
      return `🔓 ${noun} <b>${id}</b> разблокирована`;
    case 'cascade':
      return `🔗 Цепочка разблокирована · <b>${id}</b>`;
    case 'handoff':
      return `🤝 ${noun} <b>${id}</b> передана`;
    case 'duplicate':
      return `👯 Похоже на дубликат · <b>${id}</b>`;
    case 'waiting_agent':
      return `⏳ ${noun} <b>${id}</b> ждёт агента`;
    case 'question':
      return `💬 Вопрос агента · <b>${id}</b>`;
    case 'failed':
      return `⚠️ Агент не справился · <b>${id}</b>`;
    case 'stopped':
      return `⏹ Остановлено · <b>${id}</b>`;
    default:
      return `📋 ${noun} <b>${id}</b>`;
  }
}

export function buildOpenButton(
  card: TaskCardData,
  context: NotifyContext,
): { text: string; url: string } {
  // SUB-01: подзадаче нужен namespace subtask_. Иначе ссылка мёртвая —
  // parseStartParam отвергает `task_` с хвостом «-SUB-1» как мусор.
  const isSub = !!card.subtask;
  const url =
    context === 'review'
      ? isSub
        ? subtaskCommentsDeepLink(card.fullId)
        : taskCommentsDeepLink(card.fullId)
      : isSub
        ? subtaskDeepLink(card.fullId)
        : taskDeepLink(card.fullId);
  if (isLowClarity(card)) {
    return {
      text: `✏️ Уточнить ${card.fullId} →`,
      url,
    };
  }
  return {
    text: 'Открыть в приложении',
    url,
  };
}

/**
 * Unified card. Always full_id in header; always open button.
 * Review adds approve/fix callback rows (task UUID only in callback_data).
 */
export function buildTaskNotifyCard(
  card: TaskCardData,
  context: NotifyContext,
  extras?: {
    reason?: string;
    hoursLeft?: number;
    taskId?: string;
    suggestedAction?: string;
    /** ops_nack последней попытки (metadata.nack_reason) — корень эскалации. */
    nackReason?: string;
    /** ops_nack detail последней попытки (metadata.nack_detail) — сырой диагноз. */
    nackDetail?: string;
    /** Детали результата агента доступны в комментариях задачи. */
    hasDetails?: boolean;
    /**
     * Рекомендация агента (metadata.recommendation, миграция 134).
     *
     * Необязательна: контракт её не требует, поле есть только когда агент
     * прислал его сам. Обрезается — карточка Telegram ограничена 4096 символами.
     */
    recommendation?: string;
    /** DUP-01: full_id задачи-дубля («Похожа на …»). */
    duplicateOfFullId?: string;
    /** DUP-01: similarity 0..1 от find_duplicate_tasks. */
    similarity?: number;
    /** ONIT-92: имя агента, который задачу ещё не забрал. */
    agentName?: string;
    /** 214: id failed-прогона (кнопка «Снять с агента»). */
    runId?: string;
    /** 214: ref остановленного пункта — execution_id или task_id. */
    executionId?: string;
    stoppedByName?: string;
    stopReason?: string;
    errorText?: string;
    errorCode?: string;
  }
): {
  text: string;
  replyMarkup: {
    inline_keyboard: Array<
      Array<{ text: string; url?: string; callback_data?: string }>
    >;
  };
} {
  const extraLines: string[] = [];

  if (context === 'escalation' && extras?.reason) {
    extraLines.push('');
    extraLines.push(`Причина: ${escapeHtml(extras.reason)}`);
    // Корень провала из ops_nack: у эскалации max_attempts без него нет
    // деталей — только факт исчерпания попыток.
    if (extras.nackReason && extras.nackReason !== extras.reason) {
      extraLines.push(`Последняя попытка: ${escapeHtml(extras.nackReason)}`);
    }
    if (extras.nackDetail) {
      extraLines.push(`Детали: ${escapeHtml(truncateForTelegram(extras.nackDetail, 300))}`);
    }
    if (extras.suggestedAction) {
      extraLines.push(`Предлагаю: ${escapeHtml(extras.suggestedAction)}`);
    }
  } else if (extras?.reason) {
    extraLines.push('');
    extraLines.push(`Результат: ${escapeHtml(extras.reason)}`);
    if (extras.hasDetails) {
      extraLines.push('Подробности — в комментариях задачи.');
    }
  }

  // Рекомендация идёт после «Результата», но отдельным блоком: на карточке
  // эскалации этот блок не показываем — там уже есть «Предлагаю:» из
  // suggested_action, и две строки с предложением читались бы как дубль.
  if (extras?.recommendation && context !== 'escalation' && context !== 'checkpoint') {
    extraLines.push(`Рекомендация: ${escapeHtml(truncateForTelegram(extras.recommendation, 500))}`);
  }

  if (
    (context === 'deadline' || context === 'deadline_overdue') &&
    extras?.hoursLeft != null
  ) {
    const h = extras.hoursLeft;
    extraLines.push('');
    extraLines.push(
      h >= 0 ? `Осталось ${formatRemaining(h)}` : `Просрочено на ${formatRemaining(h)}`
    );
  }
  if (context === 'checkpoint') {
    extraLines.push('');
    const cp = card.checkpointMeta;
    const report = cp?.report || cp?.summary;
    if (report) {
      extraLines.push(`Отчёт: ${escapeHtml(truncateForTelegram(report, 500))}`);
    }
    if (cp?.nextAction) {
      extraLines.push(`Следующее действие: ${escapeHtml(truncateForTelegram(cp.nextAction, 300))}`);
    }
    extraLines.push('Выберите действие под карточкой или откройте задачу в приложении.');
  }
  if (context === 'question') {
    extraLines.push('');
    extraLines.push('Агент ждёт ответа, чтобы продолжить.');
    if (extras?.suggestedAction) {
      extraLines.push(`Вопрос: ${escapeHtml(truncateForTelegram(extras.suggestedAction, 500))}`);
    } else {
      extraLines.push('Причина: не хватает информации, чтобы продолжить.');
    }
  }
  if (context === 'failed') {
    extraLines.push('');
    const errText = extras?.errorText || extras?.errorCode;
    if (errText) {
      extraLines.push(`Ошибка: ${escapeHtml(truncateForTelegram(errText, 500))}`);
    }
    extraLines.push('Задачу можно попробовать снова или снять с агента.');
  }
  if (context === 'stopped') {
    extraLines.push('');
    if (extras?.stoppedByName) {
      extraLines.push(`Остановил: ${escapeHtml(extras.stoppedByName)}`);
    }
    if (extras?.stopReason) {
      extraLines.push(`Причина: ${escapeHtml(truncateForTelegram(extras.stopReason, 300))}`);
    }
    extraLines.push('Задачу можно продолжить или снять с агента.');
  }
  if (context === 'escalation_resolved') {
    extraLines.push('');
    extraLines.push('Агент может продолжить работу.');
  }
  if (context === 'review') {
    extraLines.push('');
    extraLines.push('Подтвердите результат или верните на доработку.');
  }
  if (context === 'done_approved') {
    extraLines.push('');
    extraLines.push('Задача перенесена в Сделано.');
  }
  if (context === 'waiting_agent') {
    extraLines.push('');
    extraLines.push(
      extras?.agentName
        ? `Агент ${escapeHtml(extras.agentName)} задачу ещё не забрал — у него нет активного подключения.`
        : 'Агент задачу ещё не забрал — у него нет активного подключения.',
    );
    extraLines.push('Задача ждёт, пока агент возьмёт её в работу.');
  }
  if (context === 'duplicate' && extras?.duplicateOfFullId) {
    extraLines.push('');
    extraLines.push(
      `Похожа на задачу ${escapeHtml(extras.duplicateOfFullId)}` +
        (extras.similarity != null
          ? ` (совпадение ${Math.round(extras.similarity * 100)}%)`
          : ''),
    );
    extraLines.push(
      'Если это действительно дубль — закрой одну из задач, чтобы не расползлись в работу дважды.',
    );
  }

  const header = buildHeader(context, card.fullId, !!card.subtask);
  const body = renderTaskCardBody(card, { extraLines });
  const text = `${header}\n\n${body}`.slice(0, 4096);

  const openBtn = buildOpenButton(card, context);
  let rows: Array<
    Array<{ text: string; url?: string; callback_data?: string }>
  >;

  const taskId = extras?.taskId;
  if (context === 'review' && taskId) {
    rows = [
      [
        {
          text: '✅ Согласовать',
          callback_data: `ra:approve:${taskId}`,
        },
      ],
      [
        {
          text: '🔧 Вернуть на доработку',
          callback_data: `ra:fix:${taskId}`,
        },
      ],
      [openBtn],
    ];
  } else if (context === 'escalation' && taskId) {
    rows = [
      [{ text: '✍️ Ответить', callback_data: `es:answer:${taskId}` }],
      [{ text: '👤 Передать человеку', callback_data: `es:handoff:${taskId}` }],
      [openBtn],
    ];
  } else if (context === 'question' && taskId) {
    rows = [
      [{ text: '✍️ Ответить', callback_data: `q:a:${taskId}` }],
      [openBtn],
    ];
  } else if (context === 'checkpoint' && taskId) {
    rows = [
      [
        { text: '▶️ Продолжить', callback_data: `cp:continue:${taskId}` },
        { text: '✅ Принять', callback_data: `cp:accept:${taskId}` },
      ],
      [
        { text: '↩️ Вернуть', callback_data: `cp:return:${taskId}` },
        { text: '⏹ Остановить', callback_data: `cp:stop:${taskId}` },
      ],
      [openBtn],
    ];
  } else if (context === 'failed' && taskId) {
    rows = [
      [{ text: '🔄 Повторить', callback_data: `atn:retry:${taskId}` }],
      ...(extras?.runId
        ? [[{ text: '🗑 Снять с агента', callback_data: `atn:relf:${extras.runId}` }]]
        : []),
      [openBtn],
    ];
  } else if (context === 'stopped' && (extras?.executionId || taskId)) {
    const ref = extras?.executionId || taskId;
    rows = [
      [{ text: '▶️ Продолжить', callback_data: `atn:resume:${ref}` }],
      [{ text: '🗑 Снять задачу с агента', callback_data: `atn:rels:${ref}` }],
      [openBtn],
    ];
  } else {
    rows = [[openBtn]];
  }

  return {
    text,
    replyMarkup: { inline_keyboard: rows },
  };
}

export function escapeHtml(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function miniAppDeepLink(startParam?: string): string {
  const base = `https://t.me/${CARD_CONFIG.botUsername}/${CARD_CONFIG.miniAppShortName}`;
  return startParam ? `${base}?startapp=${startParam}` : base;
}

/**
 * SUB-01: подзадача = отдельный namespace `subtask_`.
 *
 * Без этого кнопка на карточке подзадачи вела в `task_ONI-42-SUB-1`, а
 * parseStartParam такой start_param отвергает как мусор (`task_` ждёт ровно
 * `[A-Za-z]+-\d+`) — то есть тихо мёртвая ссылка: приложение открывалось, но
 * ничего не показывало. Проверено тестом на parseStartParam.
 */
export function subtaskDeepLink(fullId: string): string {
  return miniAppDeepLink(`subtask_${fullId}`);
}

/** Deep link на подзадачу сразу на вкладку «Комментарии». */
export function subtaskCommentsDeepLink(fullId: string): string {
  return miniAppDeepLink(`subtask_${fullId}_comments`);
}

export function taskDeepLink(fullId: string): string {
  return miniAppDeepLink(`task_${fullId}`);
}

/** Mini App link to a workspace Flow Board. */
export function flowDeepLink(workspaceHandle: string): string {
  return miniAppDeepLink(`flow_${workspaceHandle}`);
}

  /** FILE-01/03: deep-link сразу на вкладку «Комментарии» задачи */
export function taskCommentsDeepLink(fullId: string): string {
  return miniAppDeepLink(`task_${fullId}_comments`);
}

// ============================================================================
// 188: Уведомление о новом комментарии / @упоминании
// ============================================================================

export type CommentNotifyData = {
  fullId: string;
  title: string;
  authorName: string;
  excerpt: string;
  isMention: boolean;
  commentCount?: number;
};

/** Deep-link сразу на вкладку «Комментарии» (подзадача — свой namespace). */
export function commentNotifyDeepLink(fullId: string): string {
  return fullId.includes('-SUB-') ? subtaskCommentsDeepLink(fullId) : taskCommentsDeepLink(fullId);
}

export function buildCommentNotifyCard(data: CommentNotifyData): {
  text: string;
  replyMarkup: { inline_keyboard: Array<Array<{ text: string; url?: string }>> };
} {
  const heading = data.isMention
    ? `💬 Упоминание в задаче <b>${escapeHtml(data.fullId)}</b>`
    : `💬 Новый комментарий в задаче <b>${escapeHtml(data.fullId)}</b>`;
  const count =
    data.commentCount && data.commentCount > 1
      ? `\nВсего новых комментариев по задаче: ${data.commentCount}.`
      : '';
  const text =
    `${heading}\n\n${escapeHtml(data.title)}\n\n<b>${escapeHtml(data.authorName)}</b>:\n` +
    `<blockquote>${escapeHtml(data.excerpt)}</blockquote>${count}`;

  return {
    text,
    replyMarkup: {
      inline_keyboard: [[{ text: 'Открыть комментарии', url: commentNotifyDeepLink(data.fullId) }]],
    },
  };
}
