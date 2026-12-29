"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { Upload, X, Loader2, CheckCircle2, AlertCircle } from "lucide-react";
import { getCurrentInitData } from '@/lib/telegramInitData';
import { triggerDocumentDownload } from '@/lib/documentDownload';
import { Card } from "@/components/ui/desk-ui/Card";
import { ToggleSwitch } from "@/components/ui/desk-ui/ToggleSwitch";
import { Button } from "@/components/ui/desk-ui/Button";
import { NotchedPanel } from "@/components/ui/desk-ui/NotchedPanel";
import { CountBadge } from "@/components/ui/desk-ui/CountBadge";
import { cn } from "@/lib/cn";

const MAX_DOCUMENTS = 10;

const DOCUMENT_DOWNLOAD_ERRORS: Record<string, string> = {
  document_not_available: 'Документ недоступен для скачивания',
  document_not_found: 'Документ не найден',
  file_not_found: 'Файл документа не найден',
  forbidden: 'Нет доступа к документу',
};

// Status type for server-stored documents
// Статусы берутся из CHECK-констрейнта workspace_documents.status:
// 'processing' | 'ready' | 'failed'. Раньше здесь стояло 'completed', которого в
// БД нет, — успешно обработанный документ не попадал ни в одну ветку и не
// показывал ни иконку, ни подпись.
export type DocumentStatus = "processing" | "ready" | "failed";

export interface ServerDocumentFinding {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  line_no?: number | null;
  section?: string | null;
}

export interface ServerDocument {
  id: string;
  filename: string;
  file_type: "markdown" | "text";
  size_bytes: number;
  status: DocumentStatus;
  chunk_count: number;
  storage_path?: string;
  created_at: string;
  /** Метаданные Markdown-базы знаний (миграция 193). */
  title?: string | null;
  description?: string | null;
  doc_type?: string | null;
  doc_status?: string | null;
  trust?: string | null;
  stale_after?: string | null;
  tags?: string[];
  lint_summary?: { errors?: number; warnings?: number; secrets?: number } | null;
  error_code?: string | null;
  findings?: ServerDocumentFinding[];
  links?: Array<{
    target_kind: string;
    target_ref: string;
    to_document_id?: string | null;
    to_task_id?: string | null;
    relation_type?: string;
  }>;
  backlinks?: Array<{
    from_document_id: string;
    from_filename?: string;
    relation_type?: string;
  }>;
}

interface DocumentsCardProps {
  enabled: boolean;
  onEnabledChange: (v: boolean) => void;
  // Local files (for create flow)
  files?: File[];
  onFilesChange?: (files: File[]) => void;
  // Server documents (for edit flow)
  serverDocuments?: ServerDocument[];
  onDeleteServerDocument?: (documentId: string) => Promise<void>;
  // Shared
  disabled?: boolean;
  readOnly?: boolean;
  /** Для экспорта/импорта KB-пакета (zip). */
  workspaceId?: string;
  onDocumentsChanged?: () => void | Promise<void>;
  // Upload progress (for create flow)
  uploading?: boolean;
  uploadProgress?: number;
  uploadTotal?: number;
  // Delete tracking (for edit flow)
  deletingId?: string | null;
}

export function DocumentsCard({
  enabled,
  onEnabledChange,
  files = [],
  onFilesChange,
  serverDocuments = [],
  onDeleteServerDocument,
  disabled = false,
  readOnly = false,
  uploading = false,
  uploadProgress,
  uploadTotal,
  deletingId = null,
  workspaceId,
  onDocumentsChanged,
}: DocumentsCardProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const archiveInputRef = useRef<HTMLInputElement>(null);
  const [archiveBusy, setArchiveBusy] = useState<null | 'export' | 'import'>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [downloadingDocId, setDownloadingDocId] = useState<string | null>(null);
  const [documentDownloadError, setDocumentDownloadError] = useState<string | null>(null);
  const atLimit = files.length >= MAX_DOCUMENTS;

  const handlePicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!onFilesChange) return;
    const picked = Array.from(e.target.files ?? []);
    if (!picked.length) return;
    const existingKeys = new Set(files.map((f) => `${f.name}:${f.size}`));
    const deduped = picked.filter(
      (f) => !existingKeys.has(`${f.name}:${f.size}`)
    );
    onFilesChange([...files, ...deduped].slice(0, MAX_DOCUMENTS));
    e.target.value = "";
  };

  const removeLocalFile = (index: number) => {
    if (!onFilesChange) return;
    onFilesChange(files.filter((_, i) => i !== index));
  };

  const openPicker = () => {
    if (!enabled || atLimit || disabled) return;
    inputRef.current?.click();
  };

  const handleExportArchive = async () => {
    if (!workspaceId) return;
    setArchiveBusy('export');
    setArchiveError(null);
    try {
      const res = await fetch(`/api/workspaces/${workspaceId}/documents/export`, {
        headers: { 'x-telegram-init-data': getCurrentInitData() },
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(
          typeof data.message === 'string'
            ? data.message
            : 'Не удалось экспортировать документы'
        );
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'onitask-knowledge-base.zip';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setArchiveError(err instanceof Error ? err.message : 'Ошибка экспорта');
    } finally {
      setArchiveBusy(null);
    }
  };

  const handleDownloadDocument = async (doc: ServerDocument) => {
    if (!workspaceId || doc.status === 'failed' || downloadingDocId !== null) return;
    setDownloadingDocId(doc.id);
    setDocumentDownloadError(null);
    try {
      const res = await fetch(`/api/workspaces/${workspaceId}/documents/${doc.id}`, {
        method: 'POST',
        headers: { 'x-telegram-init-data': getCurrentInitData() },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const code = typeof data.error === 'string' ? data.error : '';
        throw new Error(
          typeof data.message === 'string'
            ? data.message
            : DOCUMENT_DOWNLOAD_ERRORS[code] || 'Не удалось скачать документ'
        );
      }
      const url = typeof data.url === 'string' ? data.url : '';
      const filename =
        typeof data.filename === 'string' && data.filename ? data.filename : doc.filename;
      if (!url) throw new Error('Не удалось скачать документ');

      await triggerDocumentDownload(url, filename);
    } catch (err) {
      setDocumentDownloadError(
        err instanceof Error ? err.message : 'Не удалось скачать документ'
      );
    } finally {
      setDownloadingDocId(null);
    }
  };

  const handleImportArchive = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !workspaceId || !enabled) return;
    setArchiveBusy('import');
    setArchiveError(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch(`/api/workspaces/${workspaceId}/documents/import`, {
        method: 'POST',
        headers: { 'x-telegram-init-data': getCurrentInitData() },
        body: formData,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          typeof data.message === 'string'
            ? data.message
            : typeof data.error === 'string'
              ? data.error
              : 'Не удалось импортировать архив'
        );
      }
      await onDocumentsChanged?.();
    } catch (err) {
      setArchiveError(err instanceof Error ? err.message : 'Ошибка импорта');
    } finally {
      setArchiveBusy(null);
      if (archiveInputRef.current) archiveInputRef.current.value = '';
    }
  };

  // Render status icon for server documents
  const renderStatusIcon = (status: DocumentStatus) => {
    switch (status) {
      case "processing":
        return <Loader2 className="h-4 w-4 animate-spin text-accent-amber" />;
      case "ready":
        return <CheckCircle2 className="h-4 w-4 text-emerald-500" />;
      case "failed":
        return <AlertCircle className="h-4 w-4 text-accent-red" />;
      default:
        return null;
    }
  };

  // Render status label for server documents
  const renderStatusLabel = (status: DocumentStatus, errorCode?: string | null) => {
    switch (status) {
      case "processing":
        return "Обработка...";
      case "ready":
        return "Готово";
      case "failed":
        return errorCode === "secret_detected" ? "Найдены секреты" : "Ошибка";
      default:
        return "";
    }
  };

  const totalDocs = files.length + serverDocuments.length;

  return (
    <Card>
      <div className="mb-4 flex items-center justify-between">
        <span className="text-[15px] font-medium text-text">Документы</span>
        <ToggleSwitch
          checked={enabled}
          onChange={(next) => {
            onEnabledChange(next);
            // Выключенная KB = только чтение: невыгруженные файлы не уходят на Save.
            if (!next && files.length > 0 && onFilesChange) onFilesChange([]);
          }}
          label="Документы"
          disabled={disabled}
        />
      </div>

      <div
        className={`overflow-hidden transition-all duration-300 ease-in-out ${
          enabled || serverDocuments.length > 0
            ? "max-h-[1200px] opacity-100"
            : "max-h-0 opacity-0"
        }`}
      >
        {/* Local files (create flow) */}
        {files.length > 0 && (
          <ul className="mb-3 flex flex-col gap-2">
            {files.map((file, i) => (
              <li key={`${file.name}-${file.size}-${i}`}>
                <NotchedPanel
                  corner="field"
                  fill="var(--color-surface)"
                  contentClassName="flex items-center justify-between px-4 py-3"
                >
                  <span className="truncate text-[14px] text-text">
                    {file.name}
                  </span>
                  {!readOnly && !uploading && (
                    <button
                      type="button"
                      onClick={() => removeLocalFile(i)}
                      aria-label={`Удалить ${file.name}`}
                      className="ml-3 shrink-0 text-text-muted hover:text-text"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </NotchedPanel>
              </li>
            ))}
          </ul>
        )}

        {/* Server documents (edit flow) */}
        {serverDocuments.length > 0 && (
          <ul className="mb-3 flex flex-col gap-2">
            {serverDocuments.map((doc) => (
              <li key={doc.id}>
                <NotchedPanel
                  corner="field"
                  fill="var(--color-surface)"
                  contentClassName="flex items-center justify-between px-4 py-3"
                >
                  {/* Left side: кнопка скачивания (имя + размер) */}
                  <button
                    type="button"
                    onClick={() => void handleDownloadDocument(doc)}
                    disabled={!workspaceId || doc.status === "failed" || downloadingDocId !== null}
                    aria-label={"Скачать " + doc.filename}
                    title={doc.status === "failed" ? "Документ недоступен для скачивания" : "Скачать файл"}
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-2 text-left transition-colors",
                      workspaceId && doc.status !== "failed" && downloadingDocId === null
                        ? "cursor-pointer"
                        : "cursor-default"
                    )}
                  >
                    {!readOnly && renderStatusIcon(doc.status)}
                    <span className="truncate text-[14px] text-text underline decoration-text-faint underline-offset-2">
                      {doc.filename}
                    </span>
                    {!readOnly && (
                      <span className="shrink-0 text-[12px] text-text-faint">
                        ({Math.round(doc.size_bytes / 1024)} KB)
                      </span>
                    )}
                    {downloadingDocId === doc.id && (
                      <Loader2 className="ml-auto h-4 w-4 shrink-0 animate-spin text-text-muted" />
                    )}
                  </button>
                  {/* Right side: status label + delete button (edit mode only) */}
                  {!readOnly && (
                    <div className="flex items-center gap-2">
                      <span className="text-[12px] text-text-muted">
                        {renderStatusLabel(doc.status, doc.error_code)}
                      </span>
                      {onDeleteServerDocument && (
                        <button
                          type="button"
                          onClick={() => onDeleteServerDocument(doc.id)}
                          aria-label={`Удалить ${doc.filename}`}
                          disabled={deletingId === doc.id}
                          className={`ml-2 shrink-0 ${
                            deletingId === doc.id
                              ? 'cursor-not-allowed opacity-40'
                              : 'text-text-muted hover:text-text'
                          }`}
                        >
                          {deletingId === doc.id ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <X className="h-4 w-4" />
                          )}
                        </button>
                      )}
                    </div>
                  )}
                </NotchedPanel>
                {doc.findings && doc.findings.length > 0 && (
                  <ul className="mt-1.5 flex flex-col gap-1 rounded-md border border-white/10 bg-white/[0.02] px-3 py-2 text-[11px] leading-4">
                    {doc.findings.slice(0, 5).map((finding, index) => (
                      <li
                        key={`${finding.code}-${finding.line_no ?? 'x'}-${index}`}
                        className={
                          finding.severity === 'error' ? 'text-red-400' : 'text-amber'
                        }
                      >
                        {finding.line_no ? `строка ${finding.line_no}: ` : ''}
                        {finding.message}
                      </li>
                    ))}
                    {doc.findings.length > 5 && (
                      <li className="text-text-faint">
                        … и ещё {doc.findings.length - 5}
                      </li>
                    )}
                  </ul>
                )}
                {((doc.links && doc.links.length > 0) ||
                  (doc.backlinks && doc.backlinks.length > 0)) && (
                  <div className="mt-1 flex flex-col gap-0.5 px-1 text-[11px] text-text-muted">
                    {doc.links && doc.links.length > 0 && (
                      <span className="truncate">
                        Ссылки: {doc.links.slice(0, 5).map((link) => link.target_ref).join(', ')}
                      </span>
                    )}
                    {doc.backlinks && doc.backlinks.length > 0 && (
                      <span className="truncate">
                        Ссылаются:{' '}
                        {doc.backlinks
                          .slice(0, 5)
                          .map((link) => link.from_filename || '…')
                          .join(', ')}
                      </span>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {!enabled && (serverDocuments.length > 0 || files.length > 0) && (
          <p className="mb-3 text-[12px] leading-[1.4] text-text-muted">
            Тумблер отключен: документы не используются в подсказках
          </p>
        )}

        {documentDownloadError && (
          <div className="mb-3 text-[12px] text-red-400">{documentDownloadError}</div>
        )}

        {/* Экспорт/импорт KB-пакета (zip) */}
        {workspaceId && (
          <div className="mb-3 flex flex-col gap-2">
            <Button
              variant="outline"
              type="button"
              onClick={() => void handleExportArchive()}
              disabled={archiveBusy !== null || uploading}
            >
              {archiveBusy === 'export' ? 'Готовим архив…' : 'Скачать архив'}
            </Button>
            {!readOnly && !disabled && (
              <>
                <input
                  ref={archiveInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  hidden
                  aria-label="Архив базы знаний"
                  onChange={(event) => void handleImportArchive(event)}
                />
                <Button
                  variant="outline"
                  type="button"
                  onClick={() => archiveInputRef.current?.click()}
                  disabled={archiveBusy !== null || uploading || !enabled}
                >
                  {archiveBusy === 'import' ? 'Импортируем…' : 'Загрузить архив'}
                </Button>
              </>
            )}
            {archiveError && (
              <div className="text-[12px] text-red-400">{archiveError}</div>
            )}
          </div>
        )}

        {/* Upload progress */}
        {uploading && uploadProgress !== undefined && uploadTotal && (
          <div className="mb-3 rounded-lg bg-surface px-4 py-3">
            <div className="mb-1 flex items-center justify-between text-[13px]">
              <span className="text-text-muted">Загрузка...</span>
              <span className="text-text-faint">
                {uploadProgress}/{uploadTotal}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-strong">
              <div
                className="h-full rounded-full bg-accent-amber transition-all duration-300"
                style={{
                  width: `${Math.round((uploadProgress / uploadTotal) * 100)}%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Upload button (local files) */}
        {!readOnly && onFilesChange && (
          <>
            <button
              type="button"
              disabled={disabled || !enabled || atLimit || uploading}
              onClick={openPicker}
              className={cn(
                "block h-10 w-full appearance-none border-0 bg-transparent p-0 text-left",
                (disabled || !enabled || atLimit || uploading) && "opacity-40"
              )}
            >
              <NotchedPanel
                corner="field"
                fill="var(--color-surface)"
                className="h-full"
                contentClassName="flex h-full w-full items-center justify-between px-4"
              >
                <span className="truncate text-base text-text-faint">
                  {uploading
                    ? "Загрузка..."
                    : disabled
                    ? "Загрузка отключена"
                    : "Выберите файл"}
                </span>
                <Upload className="h-[18px] w-[18px] shrink-0 text-text-muted" />
              </NotchedPanel>
            </button>
            <input
              ref={inputRef}
              type="file"
              accept=".md,.txt"
              multiple
              hidden
              onChange={handlePicked}
            />

            <div className="mb-4 mt-3 flex items-start justify-between gap-3">
              <p className="flex-1 text-[13px] leading-[1.4] text-text-muted">
                до {MAX_DOCUMENTS} файлов, до 512 КБ каждый, форматы .md / .txt
              </p>
              <CountBadge>{totalDocs}/{MAX_DOCUMENTS}</CountBadge>
            </div>

            <Button
              variant="outline"
              disabled={disabled || !enabled || atLimit || uploading}
              onClick={openPicker}
            >
              Добавить файл
            </Button>
          </>
        )}

        {/* Read-only mode message */}
        {readOnly && serverDocuments.length === 0 && files.length === 0 && (
          <p className="py-2 text-[13px] text-text-faint">
            Нет загруженных документов
          </p>
        )}
      </div>
    </Card>
  );
}