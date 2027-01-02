'use server';

/**
 * POST /api/tasks/import — импорт задач из CSV/JSON с предпросмотром.
 *
 * Тело: { init_data, workspace_id, format: 'csv' | 'json', content: string,
 *         mode: 'preview' | 'commit' }
 * preview — отчёт по строкам без записи; commit — вставка валидных строк
 * (только если ошибок нет). Воркеры/спринты не создаются: исполнитель ищется
 * по id или точному display_name среди активных human-воркеров доски.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import {
  authenticateRequest,
  extractInitData,
  getActiveWorkerInWorkspace,
  isWorkspaceMember,
} from '../../../../../lib/api-auth';
import { parseCsv, validateImportRow } from '../../../../../lib/taskCsv';

const MAX_CONTENT_CHARS = 2_000_000;
const MAX_ROWS = 2000;
const INSERT_CHUNK = 100;

type RawImportRow = { rowNumber: number; data: Record<string, unknown> };

type ResolvedTask = {
  title: string;
  description: string | null;
  column: string;
  priority: string;
  deadline: string | null;
  tags: string[];
  assigned_to: string | null;
  sprint_id: string | null;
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
    const content = typeof body?.content === 'string' ? body.content : '';
    const mode = body?.mode === 'commit' ? 'commit' : 'preview';

    if (!workspaceId) {
      return NextResponse.json({ error: 'workspace_id обязателен' }, { status: 400 });
    }
    if (!(await isWorkspaceMember(auth.profileId!, workspaceId))) {
      return NextResponse.json({ error: 'Доступ запрещён' }, { status: 403 });
    }
    const actor = await getActiveWorkerInWorkspace(auth.profileId!, workspaceId);
    if (!actor) {
      return NextResponse.json({ error: 'Доступ запрещён' }, { status: 403 });
    }
    if (!content.trim()) {
      return NextResponse.json({ error: 'Файл пуст' }, { status: 400 });
    }
    if (content.length > MAX_CONTENT_CHARS) {
      return NextResponse.json({ error: 'Файл слишком большой (макс. 2 МБ)' }, { status: 400 });
    }

    // ── Парсинг строк ───────────────────────────────────────────────────────
    const rawRows: RawImportRow[] = [];
    if (format === 'csv') {
      const matrix = parseCsv(content);
      if (matrix.length === 0) {
        return NextResponse.json({ error: 'Файл пуст' }, { status: 400 });
      }
      const headers = matrix[0].map((h) => h.trim().toLowerCase());
      if (!headers.includes('title')) {
        return NextResponse.json({ error: 'В CSV нет колонки title' }, { status: 400 });
      }
      for (let i = 1; i < matrix.length; i += 1) {
        const cells = matrix[i];
        if (!cells.some((c) => c.trim() !== '')) continue;
        const data: Record<string, unknown> = {};
        headers.forEach((h, idx) => {
          if (h) data[h] = cells[idx] ?? '';
        });
        rawRows.push({ rowNumber: i + 1, data });
      }
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        return NextResponse.json({ error: 'Некорректный JSON' }, { status: 400 });
      }
      const arr = Array.isArray(parsed)
        ? parsed
        : (parsed as { tasks?: unknown } | null)?.tasks;
      if (!Array.isArray(arr)) {
        return NextResponse.json({ error: 'JSON должен содержать массив задач' }, { status: 400 });
      }
      arr.forEach((item, idx) => {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          rawRows.push({ rowNumber: idx + 1, data: item as Record<string, unknown> });
        }
      });
    }

    if (rawRows.length === 0) {
      return NextResponse.json({ error: 'В файле нет строк с задачами' }, { status: 400 });
    }
    if (rawRows.length > MAX_ROWS) {
      return NextResponse.json(
        { error: `Слишком много строк: ${rawRows.length} (максимум ${MAX_ROWS})` },
        { status: 400 },
      );
    }

    // ── Справочники доски для резолва исполнителя/спринта ──────────────────
    const supabase = createServerClient();
    const [workersRes, sprintsRes] = await Promise.all([
      supabase
        .from('workers')
        .select('id, display_name')
        .eq('workspace_id', workspaceId)
        .eq('type', 'human')
        .eq('is_active', true),
      supabase.from('sprints').select('id, name').eq('workspace_id', workspaceId),
    ]);
    if (workersRes.error || sprintsRes.error) {
      return NextResponse.json(
        { error: (workersRes.error || sprintsRes.error)?.message || 'Ошибка чтения справочников' },
        { status: 500 },
      );
    }
    const workerIds = new Set<string>();
    const workersByName = new Map<string, string[]>();
    for (const w of (workersRes.data ?? []) as Array<{ id: string; display_name: string }>) {
      workerIds.add(w.id.toLowerCase());
      const key = (w.display_name ?? '').trim().toLowerCase();
      if (!key) continue;
      const list = workersByName.get(key) ?? [];
      list.push(w.id);
      workersByName.set(key, list);
    }
    const sprintIds = new Set<string>();
    const sprintsByName = new Map<string, string[]>();
    for (const s of (sprintsRes.data ?? []) as Array<{ id: string; name: string | null }>) {
      sprintIds.add(s.id.toLowerCase());
      const key = (s.name ?? '').trim().toLowerCase();
      if (!key) continue;
      const list = sprintsByName.get(key) ?? [];
      list.push(s.id);
      sprintsByName.set(key, list);
    }

    // ── Валидация строк ────────────────────────────────────────────────────
    const errors: Array<{ row: number; error: string }> = [];
    const warnings: Array<{ row: number; warning: string }> = [];
    const resolved: Array<{ row: number; task: ResolvedTask }> = [];

    for (const { rowNumber, data } of rawRows) {
      const parsedRow = validateImportRow(data);
      if (!parsedRow.ok) {
        errors.push({ row: rowNumber, error: parsedRow.error });
        continue;
      }
      const v = parsedRow.value;

      let assignedTo: string | null = null;
      if (v.assignee_id && workerIds.has(v.assignee_id)) {
        assignedTo = v.assignee_id;
      } else if (v.assignee_id) {
        warnings.push({
          row: rowNumber,
          warning: 'Исполнитель с указанным id не найден в доске — задача без исполнителя',
        });
      } else if (v.assignee_name) {
        const matches = workersByName.get(v.assignee_name.toLowerCase()) ?? [];
        if (matches.length === 1) {
          assignedTo = matches[0];
        } else if (matches.length === 0) {
          warnings.push({
            row: rowNumber,
            warning: `Исполнитель «${v.assignee_name}» не найден — задача без исполнителя`,
          });
        } else {
          warnings.push({
            row: rowNumber,
            warning: `Несколько исполнителей с именем «${v.assignee_name}» — задача без исполнителя`,
          });
        }
      }

      let sprintId: string | null = null;
      if (v.sprint_id && sprintIds.has(v.sprint_id)) {
        sprintId = v.sprint_id;
      } else if (v.sprint_id) {
        warnings.push({ row: rowNumber, warning: 'Спринт с указанным id не найден' });
      } else if (v.sprint_name) {
        const matches = sprintsByName.get(v.sprint_name.toLowerCase()) ?? [];
        if (matches.length === 1) sprintId = matches[0];
        else if (matches.length === 0) {
          warnings.push({ row: rowNumber, warning: `Спринт «${v.sprint_name}» не найден` });
        }
      }

      resolved.push({
        row: rowNumber,
        task: {
          title: v.title,
          description: v.description,
          column: v.column,
          priority: v.priority,
          deadline: v.deadline,
          tags: v.tags,
          assigned_to: assignedTo,
          sprint_id: sprintId,
        },
      });
    }

    if (mode === 'preview') {
      return NextResponse.json({
        ok: true,
        mode: 'preview',
        total: rawRows.length,
        valid: resolved.length,
        errors,
        warnings,
        preview: resolved.slice(0, 20).map((r) => ({
          row: r.row,
          title: r.task.title,
          column: r.task.column,
          priority: r.task.priority,
          deadline: r.task.deadline,
          tags: r.task.tags,
        })),
      });
    }

    // ── Commit ─────────────────────────────────────────────────────────────
    if (errors.length > 0) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Есть ошибки в строках — исправьте файл и загрузите снова',
          total: rawRows.length,
          valid: resolved.length,
          errors,
          warnings,
        },
        { status: 400 },
      );
    }
    if (resolved.length === 0) {
      return NextResponse.json({ error: 'Нет задач для импорта' }, { status: 400 });
    }

    let imported = 0;
    for (let i = 0; i < resolved.length; i += INSERT_CHUNK) {
      const chunk = resolved.slice(i, i + INSERT_CHUNK).map(({ task }) => ({
        workspace_id: workspaceId,
        title: task.title,
        description: task.description,
        column: task.column,
        priority: task.priority,
        deadline: task.deadline,
        tags: task.tags,
        assigned_to: task.assigned_to,
        sprint_id: task.sprint_id,
        is_inbox: false,
        is_blocked: false,
        needs_human: false,
        cognitive_weight: 1,
        // Массовый импорт не обогащаем по умолчанию (решение 2027-01-02):
        // триггер INSERT уважает enrichment_strategy='skip'.
        enrichment_strategy: 'skip',
        source: 'manual',
        metadata: { imported: true, import_format: format },
        created_by: actor.id,
      }));
      const { error } = await (supabase.from('tasks') as any).insert(chunk);
      if (error) {
        console.error('[POST /api/tasks/import] insert error', error);
        return NextResponse.json(
          { error: error.message, imported },
          { status: 500 },
        );
      }
      imported += chunk.length;
    }

    return NextResponse.json({
      ok: true,
      mode: 'commit',
      total: rawRows.length,
      imported,
      warnings,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
