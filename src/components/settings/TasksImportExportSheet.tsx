'use client';

/**
 * TasksImportExportSheet — импорт/экспорт задач доски (CSV/JSON).
 * Открывается из настроек («Рабочее пространство» → «Импорт и экспорт»).
 *
 * Экспорт: POST /api/tasks/export → blob → скачивание файла.
 * Импорт: файл → preview (отчёт по строкам) → commit (вставка валидных строк).
 */

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button } from '@/components/ui/desk-ui/Button';
import { getCurrentInitData } from '@/lib/telegramInitData';

interface ImportPreview {
  ok: true;
  mode: 'preview';
  total: number;
  valid: number;
  errors: Array<{ row: number; error: string }>;
  warnings: Array<{ row: number; warning: string }>;
  preview: Array<{
    row: number;
    title: string;
    column: string;
    priority: string;
    deadline: string | null;
    tags: string[];
  }>;
}

interface ImportCommitResult {
  ok: true;
  mode: 'commit';
  total: number;
  imported: number;
  warnings: Array<{ row: number; warning: string }>;
}

export interface TasksImportExportSheetProps {
  open: boolean;
  onClose: () => void;
  workspaceId?: string;
}

export function TasksImportExportSheet({
  open,
  onClose,
  workspaceId,
}: TasksImportExportSheetProps) {
  const [exportFormat, setExportFormat] = useState<'csv' | 'json'>('csv');
  const [busy, setBusy] = useState<null | 'export' | 'preview' | 'commit'>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [importFile, setImportFile] = useState<{
    name: string;
    format: 'csv' | 'json';
    content: string;
  } | null>(null);
  const [report, setReport] = useState<ImportPreview | null>(null);
  const [importResult, setImportResult] = useState<ImportCommitResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setMessage(null);
    setImportFile(null);
    setReport(null);
    setImportResult(null);
    setBusy(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [open]);

  const handleExport = async () => {
    if (!workspaceId) {
      setError('Не выбрано рабочее пространство');
      return;
    }
    setBusy('export');
    setError(null);
    setMessage(null);
    try {
      const initData = getCurrentInitData();
      if (!initData) throw new Error('Не авторизован');
      const res = await fetch('/api/tasks/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          init_data: initData,
          workspace_id: workspaceId,
          format: exportFormat,
        }),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error || 'Не удалось экспортировать задачи');
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const match = /filename="?([^";]+)"?/i.exec(disposition);
      const filename = match?.[1] || (exportFormat === 'json' ? 'tasks.json' : 'tasks.csv');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setMessage('Файл экспорта скачан');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка экспорта');
    } finally {
      setBusy(null);
    }
  };

  const runImport = async (
    mode: 'preview' | 'commit',
    file: { format: 'csv' | 'json'; content: string },
  ) => {
    if (!workspaceId) {
      setError('Не выбрано рабочее пространство');
      return;
    }
    setBusy(mode === 'preview' ? 'preview' : 'commit');
    setError(null);
    setMessage(null);
    if (mode === 'preview') {
      setReport(null);
      setImportResult(null);
    }
    try {
      const initData = getCurrentInitData();
      if (!initData) throw new Error('Не авторизован');
      const res = await fetch('/api/tasks/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          init_data: initData,
          workspace_id: workspaceId,
          format: file.format,
          content: file.content,
          mode,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        if (mode === 'preview' && Array.isArray(json.errors)) {
          setReport({
            ok: true,
            mode: 'preview',
            total: Number(json.total ?? 0),
            valid: Number(json.valid ?? 0),
            errors: json.errors as ImportPreview['errors'],
            warnings: (json.warnings as ImportPreview['warnings']) ?? [],
            preview: [],
          });
        }
        throw new Error(typeof json.error === 'string' ? json.error : 'Ошибка импорта');
      }
      if (mode === 'preview') {
        setReport(json as unknown as ImportPreview);
      } else {
        const result = json as unknown as ImportCommitResult;
        setImportResult(result);
        setReport(null);
        setImportFile(null);
        if (fileInputRef.current) fileInputRef.current.value = '';
        setMessage(`Импортировано задач: ${result.imported}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка импорта');
    } finally {
      setBusy(null);
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const format: 'csv' | 'json' = file.name.toLowerCase().endsWith('.json') ? 'json' : 'csv';
    const content = await file.text();
    const nextFile = { name: file.name, format, content };
    setImportFile(nextFile);
    await runImport('preview', nextFile);
  };

  const canCommit = Boolean(
    importFile && report && report.errors.length === 0 && report.valid > 0 && !busy,
  );

  return (
    <BottomSheet open={open} onClose={onClose}>
      <div className="flex flex-col gap-4 px-4 pb-6 pt-2">
        <div>
          <h2 className="text-[19px] font-medium text-text">Импорт и экспорт</h2>
          <p className="mt-1 text-[13px] text-text-muted">
            Задачи текущего рабочего пространства
          </p>
        </div>

        {!workspaceId && (
          <div className="rounded-md border border-amber/40 bg-amber/10 px-3 py-2 text-[13px] text-amber">
            Рабочее пространство не выбрано — откройте настройки доски и повторите.
          </div>
        )}

        {/* Агентный сценарий: честно про возможности MCP (без спринтов/подзадач) */}
        <div className="rounded-md border border-white/10 bg-white/[0.03] px-3 py-2.5 text-[12px] leading-5 text-text-muted">
          <div className="mb-1 flex items-center gap-2 text-[13px] font-medium text-text">
            <span className="rounded border border-white/15 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-text-muted">
              MCP
            </span>
            Можно поручить агенту
          </div>
          Агент может выгрузить задачи через{' '}
          <span className="text-text">get_tasks_by_column</span> (с пагинацией и полями
          description, priority, deadline, tags, …) и создать задачи через{' '}
          <span className="text-text">create_task</span> — до 50 задач в минуту на агента.
          Подключение MCP — в настройках. Для полного переноса со спринтами и
          подзадачами используйте CSV/JSON.
        </div>

        {message && (
          <div className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-[13px] text-success">
            {message}
          </div>
        )}
        {error && <div className="text-[12px] text-red-400">{error}</div>}

        {/* ── Экспорт ─────────────────────────────────────────────────── */}
        <section className="flex flex-col gap-2 border-t border-line pt-4">
          <span className="text-[14px] font-medium text-text">Экспорт задач</span>
          <div className="flex items-center gap-2">
            <select
              value={exportFormat}
              onChange={(e) => setExportFormat(e.target.value === 'json' ? 'json' : 'csv')}
              className="rounded-md border border-white/10 bg-white/[0.04] px-3 py-2 text-[14px] text-text outline-none"
              aria-label="Формат экспорта"
            >
              <option value="csv">CSV</option>
              <option value="json">JSON</option>
            </select>
            <Button
              variant="outline"
              onClick={() => void handleExport()}
              disabled={!workspaceId || busy !== null}
            >
              {busy === 'export' ? 'Готовим файл…' : 'Скачать'}
            </Button>
          </div>
        </section>

        {/* ── Импорт ──────────────────────────────────────────────────── */}
        <section className="flex flex-col gap-2 border-t border-line pt-4">
          <span className="text-[14px] font-medium text-text">Импорт задач</span>
          <p className="text-[12px] leading-4 text-text-muted">
            CSV с колонкой title (или JSON из экспорта). Сначала покажем отчёт по
            строкам, затем можно импортировать.
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.json,text/csv,application/json"
            onChange={(e) => void handleFileChange(e)}
            className="hidden"
            aria-label="Файл импорта"
          />
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
              disabled={!workspaceId || busy !== null}
            >
              {busy === 'preview' ? 'Проверяем…' : 'Выбрать файл'}
            </Button>
            {importFile && (
              <span className="min-w-0 truncate text-[12px] text-text-muted">
                {importFile.name}
              </span>
            )}
          </div>

          {report && (
            <div className="flex flex-col gap-2 rounded-md border border-white/10 bg-white/[0.03] p-3">
              <div className="text-[13px] text-text">
                Строк: {report.total} · к импорту: {report.valid} · ошибок:{' '}
                {report.errors.length}
              </div>
              {report.errors.length > 0 && (
                <ul className="flex max-h-32 flex-col gap-1 overflow-y-auto text-[12px] text-red-400">
                  {report.errors.slice(0, 10).map((e, i) => (
                    <li key={i}>
                      строка {e.row}: {e.error}
                    </li>
                  ))}
                  {report.errors.length > 10 && (
                    <li>… и ещё {report.errors.length - 10}</li>
                  )}
                </ul>
              )}
              {report.warnings.length > 0 && (
                <ul className="flex max-h-24 flex-col gap-1 overflow-y-auto text-[12px] text-amber">
                  {report.warnings.slice(0, 5).map((w, i) => (
                    <li key={i}>
                      строка {w.row}: {w.warning}
                    </li>
                  ))}
                  {report.warnings.length > 5 && (
                    <li>… и ещё {report.warnings.length - 5}</li>
                  )}
                </ul>
              )}
              {report.preview.length > 0 && (
                <ul className="flex max-h-32 flex-col gap-1 overflow-y-auto text-[12px] text-text-muted">
                  {report.preview.slice(0, 5).map((p) => (
                    <li key={p.row} className="truncate">
                      {p.title} · {p.column} · {p.priority}
                    </li>
                  ))}
                  {report.preview.length > 5 && (
                    <li>… и ещё {report.preview.length - 5}</li>
                  )}
                </ul>
              )}
              <Button
                variant="solid"
                onClick={() => {
                  if (importFile) void runImport('commit', importFile);
                }}
                disabled={!canCommit}
              >
                {busy === 'commit' ? 'Импортируем…' : `Импортировать (${report.valid})`}
              </Button>
            </div>
          )}

          {importResult && (
            <div className="text-[13px] text-text-muted">
              Импортировано задач: {importResult.imported} из {importResult.total}.
            </div>
          )}
        </section>

        <button
          type="button"
          onClick={onClose}
          disabled={busy !== null}
          className="py-1 text-center text-[13px] text-text-muted disabled:opacity-40"
        >
          Закрыть
        </button>
      </div>
    </BottomSheet>
  );
}
