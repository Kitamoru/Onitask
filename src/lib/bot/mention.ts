// src/lib/bot/mention.ts
// Проверка, адресовано ли сообщение боту в группе.
// Вынесено из webhook/route.ts, чтобы правило покрывалось тестами.

export interface BotMentionEntity {
  type?: string;
  offset?: number;
  length?: number;
}

export function isBotAddressed(params: {
  text: string;
  entities?: unknown;
  botUsername: string | null | undefined;
  replyToFromUsername?: string | null;
  replyToFromIsBot?: boolean;
}): boolean {
  const bot = String(params.botUsername ?? '').trim().replace(/^@/, '').toLowerCase();
  if (!bot) return false;

  // Reply на сообщение самого бота — тоже обращение к нему (даже без @упоминания).
  const replyAuthor = String(params.replyToFromUsername ?? '').trim().replace(/^@/, '').toLowerCase();
  if (params.replyToFromIsBot === true && replyAuthor === bot) return true;

  const entities = Array.isArray(params.entities) ? (params.entities as BotMentionEntity[]) : [];
  if (entities.length === 0) return false;
  const text = typeof params.text === 'string' ? params.text : '';

  for (const entity of entities) {
    if (!entity || typeof entity !== 'object') continue;
    const offset = Number(entity.offset ?? 0);
    const length = Number(entity.length ?? 0);
    const fragment = text.substring(offset, offset + length);

    if (entity.type === 'mention') {
      if (fragment.replace(/^@/, '').toLowerCase() === bot) return true;
    } else if (entity.type === 'bot_command') {
      const command = fragment.toLowerCase();
      const at = command.indexOf('@');
      if (at === -1) return true; // голый /chat: если апдейт дошёл до нас, команда наша
      if (command.slice(at + 1) === bot) return true;
    } else if (entity.type === 'text_mention') {
      return true;
    }
  }
  return false;
}
