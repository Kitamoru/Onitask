// src/lib/server/assistant/worker.ts
// Фоновый воркер ответа на вопрос ассистента: claim → проверки → tool-loop →
// отправка ответа/файлов → запись результата. Секреты не логируются.

import { createServerClient } from '../../../../lib/supabase';
import { validateAgentBaseUrl } from '../../../../lib/shared/agentEndpoint';
import {
  ASSISTANT_DEFAULTS,
  normalizeAssistantRole,
  trimAssistantHistory,
  truncateAssistantText,
} from './policy';
import {
  getAssistantConnector,
  getAssistantSettings,
  isAssistantConnectorUsable,
} from './settings';
import {
  claimAssistantQuestion,
  getAssistantThreadMessages,
  insertAssistantAnswerMessage,
  updateAssistantQuestion,
  type AssistantQuestionRow,
} from './store';
import { buildAssistantSystemPrompt } from './prompt';
import { fetchAssistantCompletion, resolveAssistantReasoningEffort } from './provider';
import { runAssistantToolLoop } from './loop';
import { createAssistantToolRegistry } from './tools';
import { sendAssistantTelegramDocument, sendAssistantTelegramText } from './telegram';

export type ProcessAssistantQuestionResult = 'done' | 'failed' | 'skipped' | 'not_claimed';

class AssistantWorkerError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.name = 'AssistantWorkerError';
    this.code = code;
  }
}

const FAILURE_TEXT = '⚠️ Не смог ответить на вопрос. Попробуйте позже.';
const UNAVAILABLE_TEXT = 'Ассистент сейчас недоступен.';

async function notify(question: AssistantQuestionRow, text: string): Promise<void> {
  try {
    await sendAssistantTelegramText({
      chatId: question.chat_id,
      text,
      replyToMessageId: question.reply_to_message_id,
      messageThreadId: question.message_thread_id,
    });
  } catch {
    // best-effort: пользователь уже получил 👀; ошибка доставки не должна ронять воркер.
  }
}

async function failQuestion(
  question: AssistantQuestionRow,
  code: string,
  meta: Record<string, unknown>,
  durationMs: number,
): Promise<void> {
  await updateAssistantQuestion(question.id, {
    status: 'failed',
    error: code,
    finished_at: new Date().toISOString(),
    metadata: { ...meta, duration_ms: durationMs },
  });
}

export async function processAssistantQuestion(
  questionId: string,
): Promise<ProcessAssistantQuestionResult> {
  const question = await claimAssistantQuestion(questionId);
  if (!question) return 'not_claimed';

  const startedAt = Date.now();
  const baseMeta: Record<string, unknown> = { ...(question.metadata ?? {}) };
  let answerStarted = false;

  try {
    // 1. Настройки/коннектор всё ещё активны и указывают на тот же коннектор.
    const settings = await getAssistantSettings(question.workspace_id);
    const connector = await getAssistantConnector(question.connector_id);
    if (
      !settings ||
      settings.connector_id !== question.connector_id ||
      !isAssistantConnectorUsable(connector, question.workspace_id)
    ) {
      await updateAssistantQuestion(question.id, {
        status: 'skipped',
        error: 'assistant_unavailable',
        finished_at: new Date().toISOString(),
      });
      await notify(question, UNAVAILABLE_TEXT);
      return 'skipped';
    }
    const model = connector!.model!.trim();

    // 2. Секрет коннектора (service_role RPC; только в Authorization).
    const { data: secretData, error: secretError } = await (createServerClient() as any).rpc(
      'agent_connector_get_secret',
      { p_connector_id: connector!.id },
    );
    const apiKey = typeof secretData === 'string' ? secretData.trim() : '';
    if (secretError || !apiKey) {
      throw new AssistantWorkerError('connector_secret_unavailable');
    }

    // 3. SSRF-проверка сохранённого endpoint'а перед вызовом.
    const endpoint = await validateAgentBaseUrl(connector!.base_url);
    if (!endpoint.ok) {
      throw new AssistantWorkerError('connector_endpoint_rejected');
    }

    // 4. История треда (без текущего пользовательского сообщения).
    let history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    if (question.thread_id) {
      const currentMessage = question.reply_to_message_id
        ? await (createServerClient() as any)
            .from('assistant_messages')
            .select('id')
            .eq('chat_id', question.chat_id)
            .eq('telegram_message_id', question.reply_to_message_id)
            .maybeSingle()
        : { data: null };
      const excludeIds = currentMessage?.data?.id ? [String(currentMessage.data.id)] : [];
      const rawHistory = await getAssistantThreadMessages(question.thread_id, excludeIds, 30);
      history = trimAssistantHistory(
        rawHistory,
        settings.history_limit || ASSISTANT_DEFAULTS.historyLimit,
        ASSISTANT_DEFAULTS.maxHistoryChars,
      ).map((item) => ({ role: item.role, content: item.content }));
    }

    const role = normalizeAssistantRole(question.role);
    if (!role) throw new AssistantWorkerError('invalid_role');

    const accessMode = question.access_mode ?? 'read_only';
    const messages: Array<Record<string, unknown>> = [
      {
        role: 'system',
        content: buildAssistantSystemPrompt({
          policy: question.policy,
          role,
          accessMode,
          webEnabled: question.web_enabled,
          filesEnabled: question.files_enabled,
        }),
      },
      ...history.map((item) => ({ role: item.role, content: item.content })),
      { role: 'user', content: question.question },
    ];

    const deadlineAt = startedAt + ASSISTANT_DEFAULTS.timeoutMs;
    const reasoningEffort = resolveAssistantReasoningEffort({
      model,
      reasoningEffort: connector!.limits?.reasoning_effort,
    });
    const registry = createAssistantToolRegistry({
      workspaceId: question.workspace_id,
      agentName: connector!.agent_name,
      role,
      policy: question.policy,
      accessMode,
      webEnabled: question.web_enabled,
      filesEnabled: question.files_enabled,
      deadlineAt,
      workerId: question.worker_id,
      questionId: question.id,
      chatId: question.chat_id,
      threadId: question.thread_id,
      messageThreadId: question.message_thread_id,
      telegramUserId: question.telegram_user_id,
    });

    const loopResult = await runAssistantToolLoop({
      messages,
      tools: registry.definitions,
      deadlineAt,
      callProvider: async ({ messages: loopMessages, tools, timeoutMs }) =>
        fetchAssistantCompletion({
          baseUrl: endpoint.baseUrl,
          apiKey,
          model,
          messages: loopMessages,
          tools,
          timeoutMs,
          maxTokens: ASSISTANT_DEFAULTS.maxCompletionTokens,
          reasoningEffort,
        }),
      executeTool: (name, args) => registry.execute(name, args),
    });

    const pendingDeletion = registry.pendingDeletion;
    const metaWithTools: Record<string, unknown> = {
      ...baseMeta,
      tool_names: loopResult.toolNames,
      usage: loopResult.usage,
      rounds: loopResult.rounds,
      ...(pendingDeletion
        ? {
            pending_deletion: {
              id: pendingDeletion.id,
              task_id: pendingDeletion.taskId,
              full_id: pendingDeletion.fullId,
              title: pendingDeletion.title,
            },
          }
        : {}),
    };
    if (!loopResult.ok) {
      const durationMs = Date.now() - startedAt;
      await failQuestion(question, loopResult.code ?? 'failed', metaWithTools, durationMs);
      await notify(question, FAILURE_TEXT);
      return 'failed';
    }

    // 5. Отправка ответа и файлов в исходный чат реплаем.
    let finalAnswer = loopResult.answer;
    if (pendingDeletion) {
      const suffix =
        '\n\nУдаление пока НЕ выполнено. Подтвердите удаление ' +
        (pendingDeletion.fullId ?? 'задачи') +
        ' «' +
        pendingDeletion.title +
        '»: ответьте на это сообщение «подтверждаю» или «отмена».';
      const base = truncateAssistantText(
        finalAnswer,
        Math.max(0, ASSISTANT_DEFAULTS.maxAnswerChars - suffix.length),
      );
      finalAnswer = (base + suffix).slice(0, ASSISTANT_DEFAULTS.maxAnswerChars);
    }
    const sentIds: number[] = [];
    let sentTextMessageId: number | null = null;
    if (finalAnswer) {
      const sent = await sendAssistantTelegramText({
        chatId: question.chat_id,
        text: finalAnswer,
        replyToMessageId: question.reply_to_message_id,
        messageThreadId: question.message_thread_id,
        maxChars: ASSISTANT_DEFAULTS.maxAnswerChars,
      });
      sentIds.push(sent.messageId);
      sentTextMessageId = sent.messageId;
      answerStarted = true;
    }
    for (const file of registry.generatedFiles) {
      const sent = await sendAssistantTelegramDocument({
        chatId: question.chat_id,
        file,
        replyToMessageId: question.reply_to_message_id,
        messageThreadId: question.message_thread_id,
        caption: file.filename,
      });
      sentIds.push(sent.messageId);
      answerStarted = true;
    }
    if (sentIds.length === 0) {
      throw new AssistantWorkerError('empty_answer');
    }

    const durationMs = Date.now() - startedAt;
    const answerContent =
      finalAnswer ||
      'Файлы: ' + registry.generatedFiles.map((file) => file.filename).join(', ');
    const answerMessageId = sentTextMessageId ?? sentIds[0];
    const answerMeta: Record<string, unknown> = {
      ...metaWithTools,
      duration_ms: durationMs,
      files: registry.generatedFiles.map((file) => ({
        filename: file.filename,
        mime_type: file.mimeType,
        bytes: file.bytes.length,
      })),
      sent_message_ids: sentIds,
    };

    await insertAssistantAnswerMessage({
      threadId: question.thread_id,
      workspaceId: question.workspace_id,
      chatId: question.chat_id,
      telegramMessageId: answerMessageId,
      content: answerContent,
      metadata: answerMeta,
    });
    await updateAssistantQuestion(question.id, {
      status: 'done',
      answer_message_id: answerMessageId,
      finished_at: new Date().toISOString(),
      error: null,
      metadata: answerMeta,
    });
    return 'done';
  } catch (err) {
    const code = err instanceof AssistantWorkerError ? err.code : 'worker_error';
    console.error('[Assistant] worker failed:', question.id, code);
    await failQuestion(question, code, baseMeta, Date.now() - startedAt);
    if (!answerStarted) await notify(question, FAILURE_TEXT);
    return 'failed';
  }
}
