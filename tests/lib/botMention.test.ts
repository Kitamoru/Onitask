import { describe, it, expect } from 'vitest';
import { isBotAddressed } from '../../src/lib/bot/mention';

const text = '/chat';
const cmd = (value: string) => [{ type: 'bot_command', offset: 0, length: value.length }];

describe('isBotAddressed', () => {
  it('accepts bare bot command in a group (when update reached the bot)', () => {
    expect(isBotAddressed({ text, entities: cmd(text), botUsername: 'onitask_bot' })).toBe(true);
  });

  it('accepts command explicitly addressed to this bot', () => {
    const t = '/chat@onitask_bot';
    expect(isBotAddressed({ text: t, entities: cmd(t), botUsername: 'onitask_bot' })).toBe(true);
    expect(isBotAddressed({ text: t, entities: cmd(t), botUsername: '@Onitask_Bot' })).toBe(true);
  });

  it('ignores command addressed to another bot', () => {
    const t = '/chat@other_bot';
    expect(isBotAddressed({ text: t, entities: cmd(t), botUsername: 'onitask_bot' })).toBe(false);
  });

  it('checks mention entity against bot username', () => {
    const t = '@onitask_bot вопрос';
    expect(
      isBotAddressed({
        text: t,
        entities: [{ type: 'mention', offset: 0, length: '@onitask_bot'.length }],
        botUsername: 'onitask_bot',
      }),
    ).toBe(true);
    expect(
      isBotAddressed({
        text: '@other_user вопрос',
        entities: [{ type: 'mention', offset: 0, length: '@other_user'.length }],
        botUsername: 'onitask_bot',
      }),
    ).toBe(false);
  });

  it('treats reply to the bot message as addressed without @mention', () => {
    expect(
      isBotAddressed({
        text: 'сделай это',
        entities: [],
        botUsername: 'onitask_bot',
        replyToFromUsername: 'Onitask_Bot',
        replyToFromIsBot: true,
      }),
    ).toBe(true);
    expect(
      isBotAddressed({
        text: 'сделай это',
        entities: [],
        botUsername: 'onitask_bot',
        replyToFromUsername: 'other_bot',
        replyToFromIsBot: true,
      }),
    ).toBe(false);
    expect(
      isBotAddressed({
        text: 'сделай это',
        entities: [],
        botUsername: 'onitask_bot',
        replyToFromUsername: 'onitask_bot',
        replyToFromIsBot: false,
      }),
    ).toBe(false);
  });

  it('returns false without entities or username', () => {
    expect(isBotAddressed({ text: '/chat', entities: [], botUsername: 'onitask_bot' })).toBe(false);
    expect(isBotAddressed({ text: '/chat', entities: undefined, botUsername: 'onitask_bot' })).toBe(false);
    expect(isBotAddressed({ text: '/chat', entities: cmd(text), botUsername: null })).toBe(false);
  });
});
