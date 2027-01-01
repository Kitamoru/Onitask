'use client';

/**
 * AgentAssistantTab — вкладка «Ассистент» в шите агента.
 * Управление одной активной связкой на доску, политикой, доступом,
 * аудиторией, веб/файлами и списком разрешённых чатов. Только owner/admin.
 *
 * Мобильные паттерны: поля высотой 40px и 16px текстом (без iOS-зума),
 * крупные тач-таргеты для строк/чатов, нативные select со стрелкой,
 * блокировка настроек до включения ассистента.
 */

import { useEffect, useId, useState, type ReactNode } from 'react';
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
  edit: 'Создание задач, правка полей и комментарии — в пределах прав спросившего.',
  edit_delete:
    'То же + удаление задач по правам спросившего, с подтверждением в чате.',
};

function SelectField({
  label,
  value,
  onChange,
  disabled,
  hint,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  hint?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const hintId = hint ? id + '-hint' : undefined;
  return (
    <div className="flex flex-col gap-2">
      <label
        htmlFor={id}
        className="text-xs uppercase tracking-wide text-text-muted"
      >
        {label}
      </label>
      <div className="relative">
        <select
          id={id}
          value={value}
          disabled={disabled}
          aria-describedby={hintId}
          onChange={(event) => onChange(event.target.value)}
          className="h-10 w-full appearance-none rounded-lg border border-line bg-surface pl-3 pr-10 text-base text-text outline-none transition-colors focus:border-[var(--color-line-strong)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {children}
        </select>
        <svg
          className={`pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-text-muted ${
            disabled ? 'opacity-50' : ''
          }`}
          width={16}
          height={16}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4 6l4 4 4-4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
      {hint && (
        <p id={hintId} className="text-body-sm leading-snug text-text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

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

  // Пока ассистент у этого агента не включён и не был активен, параметры
  // сохранить нельзя — блокируем поля, чтобы не выглядело «редактируется,
  // но кнопка недоступна».
  const locked = !enabled && !initiallyActive;
  const controlsDisabled = saving || locked;
  const connectorBlocksEnable = !connectorUsable && !enabled;
  const masterSwitchDisabled = saving || connectorBlocksEnable;
  const rowStateClass = controlsDisabled
    ? 'cursor-not-allowed'
    : 'cursor-pointer transition-colors active:bg-white/[0.04]';

  const markDirty = () => {
    setError(null);
    setSavedNotice(false);
  };

  const toggleChat = (chatId: number) => {
    markDirty();
    setChatIds((prev) => {
      const next = new Set(prev);
      if (next.has(chatId)) next.delete(chatId);
      else next.add(chatId);
      return next;
    });
  };

  const handleToggleEnabled = (next: boolean) => {
    markDirty();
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

  const accessModeHint =
    accessMode === 'read_only' || policy === 'kb_and_board' ? (
      ACCESS_MODE_HINTS[accessMode]
    ) : (
      <>
        {ACCESS_MODE_HINTS[accessMode]}{' '}
        Изменения начнут работать при политике «База знаний + доска».
      </>
    );

  return (
    <div className="flex flex-col gap-5">
      {anotherActive && (
        <div className="rounded-lg border border-line bg-surface p-3 text-body-sm leading-snug text-text-muted">
          Сейчас ассистент включён у агента{' '}
          <b className="text-text">{anotherActive.agent_name}</b>. Включение переключит
          ассистента на «{connector.agent_name}».
        </div>
      )}

      {!connectorUsable && (
        <div className="rounded-lg border border-line bg-surface p-3 text-body-sm leading-snug text-text-muted">
          Подключение этого агента недоступно для ассистента: нужна модель и активное
          подключение (не приостановлено). Проверьте вкладку «Подключение».
        </div>
      )}

      <label
        className={`flex min-h-[56px] items-center justify-between gap-3 rounded-lg border border-line bg-surface p-3 ${
          masterSwitchDisabled
            ? 'cursor-not-allowed'
            : 'cursor-pointer transition-colors active:bg-white/[0.04]'
        }`}
      >
        <div className={`min-w-0 ${connectorBlocksEnable ? 'opacity-50' : ''}`}>
          <div className="text-sm font-medium text-text">Ассистент активен</div>
          <div className="text-body-sm leading-snug text-text-muted">
            Отвечает в выбранных чатах на @упоминание бота.
          </div>
        </div>
        <ToggleSwitch
          checked={enabled}
          onChange={handleToggleEnabled}
          disabled={masterSwitchDisabled}
          label="Ассистент активен"
        />
      </label>

      {confirmSwitch && anotherActive && (
        <div className="rounded-lg border border-line bg-surface p-3 text-body-sm text-text">
          <p className="leading-snug">
            Ассистент уже включён у агента «{anotherActive.agent_name}». Переключить на
            «{connector.agent_name}»?
          </p>
          <div className="mt-3 grid grid-cols-2 gap-2">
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

      <SelectField
        label="Политика"
        value={policy}
        disabled={controlsDisabled}
        onChange={(value) => {
          markDirty();
          setPolicy(value as AssistantPolicy);
        }}
      >
        <option value="kb_only">Только база знаний</option>
        <option value="kb_and_board">База знаний + доска</option>
      </SelectField>

      <SelectField
        label="Режим доступа"
        value={accessMode}
        disabled={controlsDisabled}
        onChange={(value) => {
          markDirty();
          setAccessMode(value as AssistantAccessMode);
        }}
        hint={accessModeHint}
      >
        <option value="read_only">Только чтение</option>
        <option value="edit">Чтение и исправления</option>
        <option value="edit_delete">Чтение, исправления и удаление</option>
      </SelectField>

      <SelectField
        label="Кто может спрашивать"
        value={audience}
        disabled={controlsDisabled}
        onChange={(value) => {
          markDirty();
          setAudience(value as AssistantAudience);
        }}
      >
        <option value="members">Участники доски</option>
        <option value="admins">Только владелец и администратор</option>
      </SelectField>

      <div className="flex flex-col overflow-hidden rounded-lg border border-line bg-surface">
        <label
          className={`flex min-h-[56px] items-center justify-between gap-3 p-3 ${rowStateClass}`}
        >
          <div className={`min-w-0 ${controlsDisabled ? 'opacity-50' : ''}`}>
            <div className="text-sm font-medium text-text">Веб-поиск</div>
            <div className="text-body-sm leading-snug text-text-muted">
              Разрешить web_search / web_fetch.
            </div>
          </div>
          <ToggleSwitch
            checked={webEnabled}
            onChange={(next) => {
              markDirty();
              setWebEnabled(next);
            }}
            disabled={controlsDisabled}
            label="Веб-поиск"
          />
        </label>
        <label
          className={`flex min-h-[56px] items-center justify-between gap-3 border-t border-line p-3 ${rowStateClass}`}
        >
          <div className={`min-w-0 ${controlsDisabled ? 'opacity-50' : ''}`}>
            <div className="text-sm font-medium text-text">Сборка файлов</div>
            <div className="text-body-sm leading-snug text-text-muted">
              xlsx, docx, pdf, pptx — в чат, без записи в задачу.
            </div>
          </div>
          <ToggleSwitch
            checked={filesEnabled}
            onChange={(next) => {
              markDirty();
              setFilesEnabled(next);
            }}
            disabled={controlsDisabled}
            label="Сборка файлов"
          />
        </label>
      </div>

      <div className="flex flex-col gap-2">
        <div className="text-xs uppercase tracking-wide text-text-muted">
          Чаты, где разрешён ассистент
        </div>
        {data.chats.length === 0 ? (
          <p className="text-body-sm leading-snug text-text-muted">
            Нет активных привязанных чатов. Привяжите чат командой /chat в группе.
          </p>
        ) : (
          <div className="flex flex-col rounded-lg border border-line bg-surface p-2">
            {data.chats.map((chat) => {
              const id = Number(chat.chat_id);
              return (
                <label
                  key={id}
                  className={`flex min-h-[48px] items-center gap-3 rounded-md px-2 py-2 text-body-sm text-text ${rowStateClass} ${
                    controlsDisabled ? 'opacity-50' : ''
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={chatIds.has(id)}
                    disabled={controlsDisabled}
                    onChange={() => toggleChat(id)}
                    className="h-5 w-5 shrink-0 accent-[var(--color-accent)]"
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {chat.title || 'Чат ' + chat.chat_id}
                  </span>
                  <span className="shrink-0 text-body-xs tabular-nums text-text-muted">
                    {chat.chat_id}
                  </span>
                </label>
              );
            })}
          </div>
        )}
        <p className="text-body-sm leading-snug text-text-muted">
          Ответы видят все участники выбранных чатов. Действия ограничены режимом доступа и
          правами спросившего.
        </p>
      </div>

      {error && (
        <p className="text-sm text-[var(--color-error)]" role="alert">
          {error}
        </p>
      )}
      {savedNotice && (
        <p className="text-body-sm text-signal-green" role="status" aria-live="polite">
          ✓ Сохранено
        </p>
      )}

      {locked && connectorUsable && (
        <p className="text-body-sm leading-snug text-text-muted">
          Включите переключатель «Ассистент активен», чтобы настроить и сохранить параметры.
        </p>
      )}

      <Button
        variant="solid"
        type="button"
        disabled={saving || locked}
        onClick={() => void persist(enabled)}
      >
        {saving
          ? 'Сохраняем…'
          : !enabled && initiallyActive
            ? 'Выключить ассистента'
            : 'Сохранить'}
      </Button>
    </div>
  );
}
