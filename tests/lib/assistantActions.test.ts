import { describe, it, expect } from 'vitest';
import {
  buildAssistantTaskPatch,
  canAssistantCreateOrComment,
  getAssistantTaskPermission,
} from '../../src/lib/server/assistant/actions';

describe('assistant write permissions', () => {
  const task = { created_by: 'creator', assigned_to: 'assignee', column: 'in_progress' };
  const parent = { created_by: 'parentCreator', assigned_to: 'parentAssignee' };

  it('uses the same task permission rules as UI', () => {
    expect(getAssistantTaskPermission(task, null, { id: 'creator', role: 'member' })).toMatchObject({
      canEdit: true,
      canDelete: true,
    });
    expect(getAssistantTaskPermission(task, null, { id: 'assignee', role: 'member' })).toMatchObject({
      canEdit: true,
      canDelete: false,
    });
    expect(getAssistantTaskPermission(task, null, { id: 'other', role: 'member' })).toMatchObject({
      canEdit: false,
      canDelete: false,
    });
    expect(getAssistantTaskPermission(task, null, { id: 'admin-1', role: 'admin' })).toMatchObject({
      canEdit: true,
      canDelete: true,
    });
    expect(getAssistantTaskPermission(task, null, { id: 'viewer-1', role: 'viewer' })).toMatchObject({
      canEdit: false,
      canDelete: false,
    });
    // SUB-01: владение подзадачей наследуется от родителя.
    const subtask = { created_by: null, assigned_to: 'subAssignee', column: 'backlog' };
    expect(
      getAssistantTaskPermission(subtask, parent, { id: 'parentCreator', role: 'member' }),
    ).toMatchObject({ canEdit: true, canDelete: true });
    expect(
      getAssistantTaskPermission(subtask, parent, { id: 'subAssignee', role: 'member' }),
    ).toMatchObject({ canEdit: true, canDelete: false });
  });

  it('allows create/comment only for owner/admin/member', () => {
    expect(canAssistantCreateOrComment('owner')).toBe(true);
    expect(canAssistantCreateOrComment('admin')).toBe(true);
    expect(canAssistantCreateOrComment('member')).toBe(true);
    expect(canAssistantCreateOrComment('viewer')).toBe(false);
    expect(canAssistantCreateOrComment(null)).toBe(false);
  });

  it('validates and normalizes update_task fields', () => {
    const ok = buildAssistantTaskPatch({
      title: '  Новое название ',
      priority: 'high',
      tags: ['a', 'b'],
      complexity: 2,
      deadline: '2027-01-02T10:00:00Z',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.patch).toEqual({
        title: 'Новое название',
        priority: 'high',
        tags: ['a', 'b'],
        complexity: 2,
        deadline: '2027-01-02T10:00:00.000Z',
      });
    }
    expect(buildAssistantTaskPatch({ deadline: null })).toEqual({ ok: true, patch: { deadline: null } });
    expect(buildAssistantTaskPatch({}).ok).toBe(false);
    expect(buildAssistantTaskPatch({ column: 'done' }).ok).toBe(false);
    expect(buildAssistantTaskPatch({ metadata: {} }).ok).toBe(false);
    expect(buildAssistantTaskPatch({ priority: 'urgent' }).ok).toBe(false);
    expect(buildAssistantTaskPatch({ tags: ['ok', 'x'.repeat(101)] }).ok).toBe(false);
    expect(buildAssistantTaskPatch({ title: ' ' }).ok).toBe(false);
  });
});
