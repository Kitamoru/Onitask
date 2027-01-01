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
    expect(board).toContain('get_task_comments');
    expect(board).toContain('get_subtasks');
    expect(board).toContain('get_task_relations');
    expect(board).toContain('search_workspace');
    expect(board).toContain('read_task_attachment');
    expect(board).toContain('get_sprints');
    expect(board).toContain('get_active_sprint');
    expect(board).toContain('get_sprint_report');
    expect(board).toContain('suggest_sprint_scope');
    // Календарь — только MCP/личный контекст (Q1), в ассистенте его нет.
    expect(board).not.toContain('list_calendar_events');
    expect(board).not.toContain('create_calendar_event');
    expect(board).not.toContain('update_calendar_event');
    expect(board).not.toContain('delete_calendar_event');
    expect(board).toContain('list_task_templates');
    expect(board).toContain('list_recurring_tasks');
    // owner/admin-инструменты без роли не выдаются (fail-closed)
    expect(board).not.toContain('create_task_template');
    expect(board).not.toContain('create_recurring_task');
    expect(board).not.toContain('cancel_recurring_task');
    const owner = getAssistantToolAllowlist({
      policy: 'kb_and_board',
      webEnabled: false,
      filesEnabled: false,
      role: 'owner',
    });
    expect(owner).toEqual(
      expect.arrayContaining(['create_task_template', 'create_recurring_task', 'cancel_recurring_task']),
    );
    const member = getAssistantToolAllowlist({
      policy: 'kb_and_board',
      webEnabled: false,
      filesEnabled: false,
      role: 'member',
    });
    expect(member).not.toContain('create_task_template');
    expect(member).not.toContain('create_recurring_task');
    expect(member).not.toContain('cancel_recurring_task');
    const kbOwner = getAssistantToolAllowlist({
      policy: 'kb_only',
      webEnabled: false,
      filesEnabled: false,
      role: 'owner',
    });
    expect(kbOwner).not.toContain('create_task_template');
    expect(kbOwner).not.toContain('list_task_templates');
    expect(board).toContain('query_board_analytics');
    expect(board).toContain('create_report');
    expect(board).toContain('save_report');
    expect(board).toContain('list_reports');
    expect(board).toContain('schedule_report');
    expect(board).toContain('list_report_schedules');
    expect(board).toContain('cancel_report_schedule');
    expect(board).not.toContain('get_workspace_settings');
    expect(board).not.toContain('web_search');
    expect(board).not.toContain('create_xlsx');

    const full = getAssistantToolAllowlist({ policy: 'kb_and_board', webEnabled: true, filesEnabled: true });
    expect(full).toEqual(
      expect.arrayContaining(['web_search', 'web_fetch', 'create_xlsx', 'create_docx', 'create_pdf', 'create_pptx']),
    );
    expect(full.some((name) => ['create_task', 'move_task', 'send_message_to_chat', 'update_task'].includes(name))).toBe(false);
  });

  it('builds write allowlist by access mode and never exposes writes in kb_only', () => {
    expect(ASSISTANT_DEFAULTS.maxWriteCalls).toBe(3);
    const readOnly = getAssistantToolAllowlist({
      policy: 'kb_and_board',
      webEnabled: false,
      filesEnabled: false,
      accessMode: 'read_only',
    });
    expect(readOnly).not.toContain('create_task');
    expect(readOnly).not.toContain('update_task');
    expect(readOnly).not.toContain('add_comment');
    expect(readOnly).not.toContain('delete_task');
    expect(readOnly).toContain('query_board_analytics');
    expect(readOnly).toContain('get_task_comments');
    expect(readOnly).toContain('get_subtasks');
    expect(readOnly).toContain('get_task_relations');
    expect(readOnly).toContain('search_workspace');
    expect(readOnly).toContain('read_task_attachment');
    expect(readOnly).toContain('get_sprints');
    expect(readOnly).toContain('get_active_sprint');
    expect(readOnly).toContain('get_sprint_report');
    expect(readOnly).toContain('suggest_sprint_scope');
    expect(readOnly).toContain('create_report');
    expect(readOnly).toContain('save_report');
    expect(readOnly).toContain('list_reports');
    expect(readOnly).toContain('schedule_report');
    expect(readOnly).toContain('list_report_schedules');
    expect(readOnly).toContain('cancel_report_schedule');
    expect(readOnly).not.toContain('apply_task_template');

    const edit = getAssistantToolAllowlist({
      policy: 'kb_and_board',
      webEnabled: false,
      filesEnabled: false,
      accessMode: 'edit',
    });
    expect(edit).toEqual(expect.arrayContaining(['create_task', 'update_task', 'add_comment']));
    expect(edit).not.toContain('delete_task');
    expect(edit).toContain('apply_task_template');

    const editDelete = getAssistantToolAllowlist({
      policy: 'kb_and_board',
      webEnabled: false,
      filesEnabled: false,
      accessMode: 'edit_delete',
    });
    expect(editDelete).toEqual(expect.arrayContaining(['create_task', 'update_task', 'add_comment', 'delete_task']));

    const kbOnly = getAssistantToolAllowlist({
      policy: 'kb_only',
      webEnabled: false,
      filesEnabled: false,
      accessMode: 'edit_delete',
    });
    expect(kbOnly).toEqual(['search_docs', 'get_doc']);
    expect(kbOnly).not.toContain('query_board_analytics');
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
