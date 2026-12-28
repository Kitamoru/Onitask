import { afterEach, describe, expect, it, vi } from 'vitest';
import { triggerDocumentDownload } from '../../src/lib/documentDownload';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('triggerDocumentDownload', () => {
  it('в Telegram WebApp использует нативный downloadFile и не трогает fetch/blob', async () => {
    const downloadFile = vi.fn(
      (_params: { url: string; file_name: string }, cb?: (accepted: boolean) => void) => {
        cb?.(true);
      }
    );
    vi.stubGlobal('window', { Telegram: { WebApp: { downloadFile } } });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await triggerDocumentDownload('https://onitask.example/api/doc?t=abc', 'guide.md');

    expect(downloadFile).toHaveBeenCalledWith(
      { url: 'https://onitask.example/api/doc?t=abc', file_name: 'guide.md' },
      expect.any(Function)
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('если пользователь отменил нативный downloadFile — fallback не запускается', async () => {
    const downloadFile = vi.fn(
      (_params: { url: string; file_name: string }, cb?: (accepted: boolean) => void) => {
        cb?.(false);
      }
    );
    vi.stubGlobal('window', { Telegram: { WebApp: { downloadFile } } });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await triggerDocumentDownload('https://onitask.example/api/doc?t=abc', 'guide.md');

    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('без Telegram (или при ошибке downloadFile) скачивает через blob-ссылку', async () => {
    vi.stubGlobal('window', {
      Telegram: {
        WebApp: {
          downloadFile: () => {
            throw new Error('unsupported');
          },
        },
      },
    });
    const link = { href: '', download: '', click: vi.fn(), remove: vi.fn() };
    const appendChild = vi.fn();
    vi.stubGlobal('document', {
      createElement: vi.fn(() => link),
      body: { appendChild },
    });
    const fetchSpy = vi.fn(async () => new Response(new Blob(['# Гайд'], { type: 'text/markdown' })));
    vi.stubGlobal('fetch', fetchSpy);
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:doc-1');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.useFakeTimers();

    await triggerDocumentDownload('https://onitask.example/api/doc?t=abc', 'guide.md');

    expect(fetchSpy).toHaveBeenCalledWith('https://onitask.example/api/doc?t=abc');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(appendChild).toHaveBeenCalledWith(link);
    expect(link.href).toBe('blob:doc-1');
    expect(link.download).toBe('guide.md');
    expect(link.click).toHaveBeenCalledTimes(1);
    expect(link.remove).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:doc-1');
  });
});
