'use client';

/**
 * AgentAssistantTab — вкладка «Ассистент» в шите агента.
 * Управление одной активной связкой на доску, политикой, аудиторией,
 * веб/файлами и списком разрешённых чатов. Только owner/admin.
 */

import { useEffect, useState } from 'react';
import { Button, ToggleSwitch } from '@/components/ui/desk-ui';
import type { AgentConnector } from '@/lib/api/agents';
import {
  saveAssistantSettings,
  type AssistantAccessMode,
  type AssistantAudience,
  type AssistantPolicy,
  type AssistantSettingsData,
} from '@/lib/api/assistant';

export interface AgentAssistantTabProps {
  workspaceId: string;
  connector: AgentConnector;
  data: AssistantSettingsData;
  onDataChange: (data: AssistantSettingsData) => void;
  onSaved?: () => void;
}

const ERROR_MESSAGES: Record<string, string> = {
  model_required: 'У агента не указана модель — заполните её на вкладке «Подключение».',
  connector_unavailable: 'Подключение агента недоступно (приостановлено или отключено).',
  connector_kind_unsupported: 'Ассистент поддерживает только openai-совместимые подключения.',
  connector_not_found: 'Подключение агента не найдено.',
  no_chats_selected: 'Выберите хотя бы один чат.',
  admin_required: 'Нужны права владельца или администратора доски.',
  unauthorized: 'Откройте приложение из Telegram.',
  database_error: 'Не удалось сохранить (ошибка БД). Попробуйте позже.',
  invalid_access_mode: 'Недопустимый режим доступа.',
};

const ACCESS_MODE_HINTS: Record<AssistantAccessMode, string> = {
  read_only: 'Только поиск и просмотр данных.',
  edit: 'Чтение, создание задач, исправление полей и комментарии — в пределах прав спросившего.',
  edit_delete:
    'То же + удаление задач, если у спросившего есть право удаления (с подтверждением в чате).',
};

export function AgentAssistantTab({
  workspaceId,
  connector,
  data,
  onDataChange,
  onSaved,
}: AgentAssistantTabProps) {
  const settings = data.settings;
  const activeConnector = data.active_connector;
  const anotherActive =
    settings && settings.connector_id !== connector.id ? activeConnector : null;
  const initiallyActive = settings?.connector_id === connector.id;
  const connectorUsable =
    connector.kind === 'openai_chat' &&
    connector.is_active &&
    !connector.is_paused &&
    Boolean(connector.model?.trim());

  const [enabled, setEnabled] = useState(initiallyActive);
  const [policy, setPolicy] = useState<AssistantPolicy>(settings?.policy ?? 'kb_only');
  const [accessMode, setAccessMode] = useState<AssistantAccessMode>(
    settings?.access_mode ?? 'read_only',
  );
  const [audience, setAudience] = useState<AssistantAudience>(settings?.audience ?? 'members');
  const [webEnabled, setWebEnabled] = useState(settings?.web_enabled ?? false);
  const [filesEnabled, setFilesEnabled] = useState(settings?.files_enabled ?? false);
  const [chatIds, setChatIds] = useState<Set<number>>(
    () =>
      new Set(
        data.chats
          .filter((chat) => chat.assistant_enabled)
          .map((chat) => Number(chat.chat_id)),
      ),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState(false);

  useEffect(() => {
    setEnabled(data.settings?.connector_id === connector.id);
    setPolicy(data.settings?.policy ?? 'kb_only');
    setAccessMode(data.settings?.access_mode ?? 'read_only');
    setAudience(data.settings?.audience ?? 'members');
    setWebEnabled(data.settings?.web_enabled ?? false);
    setFilesEnabled(data.settings?.files_enabled ?? false);
    setChatIds(
      new Set(
        data.chats
          .filter((chat) => chat.assistant_enabled)
          .map((chat) => Number(chat.chat_id)),
      ),
    );
    setConfirmSwitch(false);
  }, [data, connector.id]);

  const toggleChat = (chatId: number) => {
    setSavedNotice(false);
    setChatIds((prev) => {
      const next = new Set(prev);
      if (next.has(chatId)) next.delete(chatId);
      else next.add(chatId);
      return next;
    });
  };

  const handleToggleEnabled = (next: boolean) => {
    setError(null);
    setSavedNotice(false);
    if (!next) {
      setEnabled(false);
      return;
    }
    if (!connectorUsable) {
      setError(ERROR_MESSAGES.model_required);
      return;
    }
    if (anotherActive) {
      setConfirmSwitch(true);
      return;
    }
    setEnabled(true);
  };

  const persist = async (nextEnabled: boolean) => {
    setError(null);
    setSavedNotice(false);
    if (nextEnabled) {
      if (!connectorUsable) {
        setError(ERROR_MESSAGES.model_required);
        return;
      }
      if (chatIds.size === 0) {
        setError('Выберите хотя бы один чат.');
        return;
      }
    }
    setSaving(true);
    const result = await saveAssistantSettings({
      workspaceId,
      connectorId: connector.id,
      enabled: nextEnabled,
      policy,
      audience,
      accessMode,
      webEnabled,
      filesEnabled,
      chatIds: nextEnabled ? [...chatIds] : [],
    });
    setSaving(false);
    if (result.error || !result.data) {
      setError(
        ERROR_MESSAGES[result.error ?? ''] ??
          result.message ??
          'Не удалось сохранить настройки ассистента.',
      );
      return;
    }
    onDataChange(result.data);
    setSavedNotice(true);
    onSaved?.();
  };

  const confirmSwitchNow = () => {
    setConfirmSwitch(false);
    setEnabled(true);
    void persist(true);
  };

  return (
    <div className="flex flex-col gap-5">
      {anotherActive && (
        <div className="rounded-lg border border-line bg-surface p-3 text-body-sm text-text-muted">
          Сейчас ассистент включён у агента{' '}
          <b className="text-text">{anotherActive.agent_name}</b>. Включение переключит
          ассистента на «{connector.agent_name}».
        </div>
      )}

      {!connectorUsable && (
        <div className="rounded-lg border border-line bg-surface p-3 text-body-sm text-text-muted">
          Подключение этого агента недоступно для ассистента: нужна модель и активное
          подключение (не приостановлено). Проверьте вкладку «Подключение».
        </div>
      )}

      <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-surface p-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-text">Ассистент активен</div>
          <div className="text-body-sm text-text-muted">
            Отвечает в выбранных чатах на @упоминание бота.
          </div>
        </div>
        <ToggleSwitch
          checked={enabled}
          onChange={handleToggleEnabled}
          disabled={saving}
          label="Ассистент активен"
        />
      </div>

      {confirmSwitch && anotherActive && (
        <div className="rounded-lg border border-line bg-surface p-3 text-body-sm text-text">
          <p>
            Ассистент уже включён у агента «{anotherActive.agent_name}». Переключить на
            «{connector.agent_name}»?
          </p>
          <div className="mt-3 flex gap-2">
            <Button variant="solid" type="button" disabled={saving} onClick={confirmSwitchNow}>
              Переключить
            </Button>
            <Button
              variant="outline"
              type="button"
              disabled={saving}
              onClick={() => setConfirmSwitch(false)}
            >
              Отмена
            </Button>
          </div>
        </div>
      )}

      <label className="flex flex-col gap-2">
        <span className="text-xs uppercase tracking-wide text-text-muted">Политика</span>
        <select
          value={policy}
          disabled={saving}
          onChange={(event) => {
            setSavedNotice(false);
            setPolicy(event.target.value as AssistantPolicy);
          }}
          className="rounded-lg border border-line bg-surface px-3 py-2 text-sm text-text"
        >
          <option value="kb_only">Только база знаний</option>
          <option value="kb_and_board">База знаний + доска</option>
        </select>
      </label>

      <label className="flex flex-col gap-2">
        <span className="text-xs uppercase tracking-wide text-text-muted">Режим доступа</span>
        <select
          value={accessMode}
          disabled={saving}
          onChange={(event) => {
            setSavedNotice(false);
            setAccessMode(event.target.value as AssistantAccessMode);
          }}
          className="rounded-lg border border-line bg-surface px-3 py-2 text-sm text-text"
        >
          <option value="read_only">Только чтение</option>
          <option value="edit">Чтение и исправления</option>
          <option value="edit_delete">Чтение, исправления и удаление</option>
        </select>
        <span className="text-body-sm text-text-muted">{ACCESS_MODE_HINTS[accessMode]}</span>
        {accessMode !== 'read_only' && policy !== 'kb_and_board' && (
          <span className="text-body-sm text-text-muted">
            Изменения начнут работать при политике «База знаний + доска».
          </span>
        )}
      </label>

      {accessMode !== 'read_only' && policy === 'kb_and_board' && (
        <div className="rounded-lg border border-line bg-surface p-3 text-body-sm text-text-muted">
          Ассистент сможет вносить изменения в доску от имени спросившего. Действия ограничены
          его правами и записываются в аудит
          {accessMode === 'edit_delete'
            ? '; удаление — только после подтверждения в чате.'
            : '.'}
        </div>
      )}

      <label className="flex flex-col gap-2">
        <span className="text-xs uppercase tracking-wide text-text-muted">Кто может спрашивать</span>
        <select
          value={audience}
          disabled={saving}
          onChange={(event) => {
            setSavedNotice(false);
            setAudience(event.target.value as AssistantAudience);
          }}
          className="rounded-lg border border-line bg-surface px-3 py-2 text-sm text-text"
        >
          <option value="members">Участники доски (member / admin / owner)</option>
          <option value="admins">Только owner / admin</option>
        </select>
      </label>

      <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-text">Веб-поиск</div>
            <div className="text-body-sm text-text-muted">
              Разрешить web_search / web_fetch (Tavily и резервные источники).
            </div>
          </div>
          <ToggleSwitch
            checked={webEnabled}
            onChange={(next) => {
              setSavedNotice(false);
              setWebEnabled(next);
            }}
            disabled={saving}
            label="Веб-поиск"
          />
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-text">Сборка файлов</div>
            <div className="text-body-sm text-text-muted">
              xlsx, docx, pdf, pptx — файлы отправляются в этот чат, в задачу не пишутся.
            </div>
          </div>
          <ToggleSwitch
            checked={filesEnabled}
            onChange={(next) => {
              setSavedNotice(false);
              setFilesEnabled(next);
            }}
            disabled={saving}
            label="Сборка файлов"
          />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="text-xs uppercase tracking-wide text-text-muted">
          Чаты, где разрешён ассистент
        </div>
        {data.chats.length === 0 ? (
          <p className="text-body-sm text-text-muted">
            Нет активных привязанных чатов. Привяжите чат командой /chat в группе.
          </p>
        ) : (
          <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-3">
            {data.chats.map((chat) => {
              const id = Number(chat.chat_id);
              return (
                <label key={id} className="flex items-center gap-3 text-body-sm text-text">
                  <input
                    type="checkbox"
                    checked={chatIds.has(id)}
                    disabled={saving}
                    onChange={() => toggleChat(id)}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {chat.title || 'Чат ' + chat.chat_id}
                  </span>
                  <span className="text-xs text-text-muted">{chat.chat_id}</span>
                </label>
              );
            })}
          </div>
        )}
        <p className="text-body-sm text-text-muted">
          Ответы ассистента видны всем участникам выбранных чатов, даже если они не входят в
          доску. Действия ассистента ограничены выбранным режимом доступа и правами спросившего.
        </p>
      </div>

      {error && (
        <p className="text-sm text-[var(--color-error)]" role="alert">
          {error}
        </p>
      )}
      {savedNotice && <p className="text-body-sm text-text-muted">✓ Сохранено</p>}

      <Button
        variant="solid"
        type="button"
        disabled={saving || (!enabled && !initiallyActive)}
        onClick={() => void persist(enabled)}
      >
        {saving
          ? 'Сохраняем…'
          : enabled
            ? 'Сохранить'
            : initiallyActive
              ? 'Выключить ассистента'
              : 'Сохранить'}
      </Button>
      {!enabled && !initiallyActive && (
        <p className="text-body-sm text-text-muted">
          Включите переключатель «Ассистент активен», чтобы применить настройки.
        </p>
      )}
    </div>
  );
}
