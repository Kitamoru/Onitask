"use client";

import { X } from 'lucide-react';
import { Card } from '@/components/ui/desk-ui/Card';
import { NotchedPanel } from '@/components/ui/desk-ui/NotchedPanel';

export type LinkedTelegramChat = {
  chat_id: number;
  title: string | null;
  is_active: boolean;
  linked_at: string;
};

/**
 * Раздел «Привязанные чаты» в настройках доски — по образцу «Внешних ссылок».
 *
 * Список приходит из public.workspace_telegram_chats (привязки создаёт бот
 * командой /chat в групповом чате). Крестик отвязывает чат отдельным
 * DELETE-запросом: полный refresh здесь не годится — он снёс бы остальные
 * привязки.
 */
export function TelegramChatsCard({
  chats,
  onUnlink,
  unlinkingChatId = null,
  readOnly = false,
}: {
  chats: LinkedTelegramChat[];
  onUnlink?: (chatId: number) => void | Promise<void>;
  unlinkingChatId?: number | null;
  readOnly?: boolean;
}) {
  return (
    <Card>
      <div className="mb-4 flex items-center justify-between">
        <span className="text-[15px] font-medium text-text">Привязанные чаты</span>
      </div>

      {chats.length === 0 ? (
        <p className="text-[13px] text-text-faint">
          Чат привязывается командой /chat в групповом чате — её выдаёт
          администратор доски.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {chats.map((chat) => (
            <li key={chat.chat_id}>
              <NotchedPanel
                corner="field"
                fill="var(--color-surface)"
                contentClassName="flex items-center justify-between px-4 py-3"
              >
                <div className="min-w-0">
                  <p className="truncate text-[14px] text-text">
                    {chat.title || 'Без названия'}
                  </p>
                  <p className="truncate text-[12px] text-text-faint">
                    chat_id: {chat.chat_id}
                  </p>
                </div>
                {!readOnly && onUnlink && (
                  <button
                    type="button"
                    onClick={() => onUnlink(chat.chat_id)}
                    disabled={unlinkingChatId === chat.chat_id}
                    aria-label="Отвязать чат"
                    className="ml-3 shrink-0 text-text-muted disabled:opacity-50"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </NotchedPanel>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
