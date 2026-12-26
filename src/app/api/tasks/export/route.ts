'use server';

/**
 * POST /api/tasks/export — выгрузка задач доски в CSV или JSON.
 *
 * Тело: { init_data, workspace_id, format?: 'csv' | 'json' }
 * Возвращает файл (Content-Disposition: attachment). CSV — UTF-8 с BOM и CRLF,
 * чтобы Excel корректно открывал кириллицу.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
} from '../../../../../lib/api-auth';
import { TASK_EXPORT_HEADERS, toCsv } from '../../../../../lib/taskCsv';

const PAGE_SIZE = 1000;
const MAX_EXPORT_ROWS = 10000;

type TaskExportRow = {
  id: string;
  task_number: number | null;
  title: string;
  description: string | null;
  column: string;
  priority: string;
  deadline: string | null;
  tags: string[] | null;
  assigned_to: string | null;
  created_by: string | null;
  reviewer_id: string | null;
  sprint_id: string | null;
  parent_task_id: string | null;
  subtask_index: number | null;
  created_at: string | null;
  updated_at: string | null;
};

export async function POST(request: NextRequest) {
  try {
    const initData = await extractInitData(request);
    const auth = await authenticateRequest(initData);
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const workspaceId = typeof body?.workspace_id === 'string' ? body.workspace_id : '';
    const format = body?.format === 'json' ? 'json' : 'csv';
    if (!workspaceId) {
      return NextResponse.json({ error: 'workspace_id обязателен' }, { status: 400 });
    }
    if (!(await isWorkspaceMember(auth.profileId!, workspaceId))) {
      return NextResponse.json({ error: 'Доступ запрещён' }, { status: 403 });
    }

    const supabase = createServerClient();
    const { data: workspace, error: wsError } = await supabase
      .from('workspaces')
      .select('id, slug, task_prefix')
      .eq('id', workspaceId)
      .maybeSingle();
    if (wsError) {
      return NextResponse.json({ error: wsError.message }, { status: 500 });
    }

    const tasks: TaskExportRow[] = [];
    for (let from = 0; from < MAX_EXPORT_ROWS; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from('tasks')
        .select('*')
        .eq('workspace_id', workspaceId)
        .order('created_at', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      const chunk = (data ?? []) as unknown as TaskExportRow[];
      tasks.push(...chunk);
      if (chunk.length < PAGE_SIZE) break;
    }

    const [workersRes, sprintsRes] = await Promise.all([
      supabase.from('workers').select('id, display_name').eq('workspace_id', workspaceId),
      supabase.from('sprints').select('id, name').eq('workspace_id', workspaceId),
    ]);
    if (workersRes.error || sprintsRes.error) {
      return NextResponse.json(
        { error: (workersRes.error || sprintsRes.error)?.message || 'Ошибка чтения справочников' },
        { status: 500 },
      );
    }

    const workerNames = new Map<string, string>();
    for (const w of (workersRes.data ?? []) as Array<{ id: string; display_name: string }>) {
      workerNames.set(w.id, w.display_name);
    }
    const sprintNames = new Map<string, string>();
    for (const s of (sprintsRes.data ?? []) as Array<{ id: string; name: string }>) {
      sprintNames.set(s.id, s.name);
    }

    const prefix = workspace?.task_prefix ?? '';
    const fullIdOf = (task: TaskExportRow): string => {
      if (task.task_number != null) return `${prefix}-${task.task_number}`;
      if (task.parent_task_id && task.subtask_index != null) {
        return `${prefix}-SUB-${task.subtask_index}`;
      }
      return '';
    };

    const records = tasks.map((task) => ({
      id: task.id,
      full_id: fullIdOf(task),
      title: task.title,
      description: task.description ?? '',
      column: task.column,
      priority: task.priority,
      deadline: task.deadline ?? '',
      tags: (task.tags ?? []).join(';'),
      assignee_id: task.assigned_to ?? '',
      assignee_name: task.assigned_to ? workerNames.get(task.assigned_to) ?? '' : '',
      created_by_name: task.created_by ? workerNames.get(task.created_by) ?? '' : '',
      reviewer_name: task.reviewer_id ? workerNames.get(task.reviewer_id) ?? '' : '',
      sprint_id: task.sprint_id ?? '',
      sprint_name: task.sprint_id ? sprintNames.get(task.sprint_id) ?? '' : '',
      parent_task_id: task.parent_task_id ?? '',
      created_at: task.created_at ?? '',
      updated_at: task.updated_at ?? '',
    }));

    const slug = (workspace?.slug ?? 'workspace').replace(/[^a-z0-9_-]/gi, '-');
    const date = new Date().toISOString().slice(0, 10);
    const filename = `tasks-${slug}-${date}.${format}`;

    if (format === 'json') {
      const payload = {
        exported_at: new Date().toISOString(),
        workspace_id: workspaceId,
        count: records.length,
        tasks: records,
      };
      return new NextResponse(JSON.stringify(payload, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      });
    }

    const rows: Array<Array<unknown>> = [Array.from(TASK_EXPORT_HEADERS)];
    for (const r of records) {
      rows.push(TASK_EXPORT_HEADERS.map((h) => r[h]));
    }
    const csv = `\uFEFF${toCsv(rows)}`;

    return new NextResponse(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
