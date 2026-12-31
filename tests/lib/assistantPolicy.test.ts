import { describe, it, expect } from 'vitest';
import {
  ASSISTANT_DEFAULTS,
  getAssistantToolAllowlist,
  isAssistantChatType,
  isAssistantRoleAllowed,
  normalizeAssistantRole,
  stripAssistantMention,
  trimAssistantHistory,
  truncateAssistantText,
} from '../../src/lib/server/assistant/policy';

describe('assistant policy', () => {
  it('allows only owner/admin/member and respects audience', () => {
    expect(isAssistantRoleAllowed('owner', 'members')).toBe(true);
    expect(isAssistantRoleAllowed('admin', 'admins')).toBe(true);
    expect(isAssistantRoleAllowed('member', 'members')).toBe(true);
    expect(isAssistantRoleAllowed('member', 'admins')).toBe(false);
    expect(isAssistantRoleAllowed('viewer', 'members')).toBe(false);
    expect(isAssistantRoleAllowed('agent', 'members')).toBe(false);
    expect(isAssistantRoleAllowed(null, 'members')).toBe(false);
    expect(normalizeAssistantRole('member')).toBe('member');
    expect(normalizeAssistantRole('viewer')).toBeNull();
  });

  it('builds tool allowlist from policy and toggles', () => {
    expect(getAssistantToolAllowlist({ policy: 'kb_only', webEnabled: false, filesEnabled: false })).toEqual([
      'search_docs',
      'get_doc',
    ]);
    const board = getAssistantToolAllowlist({ policy: 'kb_and_board', webEnabled: false, filesEnabled: false });
    expect(board).toContain('find_tasks');
    expect(board).toContain('get_tasks_by_column');
    expect(board).toContain('get_task_context');
    expect(board).not.toContain('get_workspace_settings');
    expect(board).not.toContain('web_search');
    expect(board).not.toContain('create_xlsx');

    const full = getAssistantToolAllowlist({ policy: 'kb_and_board', webEnabled: true, filesEnabled: true });
    expect(full).toEqual(
      expect.arrayContaining(['web_search', 'web_fetch', 'create_xlsx', 'create_docx', 'create_pdf', 'create_pptx']),
    );
    expect(full.some((name) => ['create_task', 'move_task', 'send_message_to_chat', 'update_task'].includes(name))).toBe(false);
  });

  it('detects group chat types', () => {
    expect(isAssistantChatType('group')).toBe(true);
    expect(isAssistantChatType('supergroup')).toBe(true);
    expect(isAssistantChatType('private')).toBe(false);
    expect(isAssistantChatType('channel')).toBe(false);
  });

  it('strips only the bot mention', () => {
    expect(stripAssistantMention('@Onitask  какой статус ONIT-42?', 'onitask')).toBe('какой статус ONIT-42?');
    expect(stripAssistantMention('Привет, @onitask! Что с релизом?', 'onitask')).toBe('Привет, ! Что с релизом?');
    expect(stripAssistantMention('вопрос @other_user', 'onitask')).toBe('вопрос @other_user');
    expect(stripAssistantMention('без упоминания', 'onitask')).toBe('без упоминания');
  });

  it('trims history by message count and total chars, keeping chronological order', () => {
    const msgs = [
      { role: 'user', content: 'aaa', created_at: '1' },
      { role: 'assistant', content: 'bbb', created_at: '2' },
      { role: 'user', content: 'ccc', created_at: '3' },
      { role: 'assistant', content: 'ddd', created_at: '4' },
    ];
    expect(trimAssistantHistory(msgs, 2, 100).map((m) => m.content)).toEqual(['ccc', 'ddd']);
    expect(trimAssistantHistory(msgs, 10, 5).map((m) => m.content)).toEqual(['ddd']);
    expect(trimAssistantHistory(msgs, 10, 7).map((m) => m.content)).toEqual(['ccc', 'ddd']);
    const many = Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: 'm' + i }));
    const trimmed = trimAssistantHistory(many);
    expect(trimmed).toHaveLength(ASSISTANT_DEFAULTS.historyLimit);
    expect(trimmed[0].content).toBe('m2');
    expect(trimmed[trimmed.length - 1].content).toBe('m11');
  });

  it('truncates text with ellipsis', () => {
    expect(truncateAssistantText('abcdef', 4)).toBe('abc…');
    expect(truncateAssistantText('abc', 4)).toBe('abc');
  });
});
