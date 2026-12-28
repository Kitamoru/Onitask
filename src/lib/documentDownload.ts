// src/lib/documentDownload.ts
// Скачивание файла документа KB: в Telegram WebApp — через нативный
// downloadFile (WebView не открывает blob-страницу и не уводит из приложения),
// в обычном браузере — через blob + <a download>.

type TelegramDownloadFileWebApp = {
  downloadFile?: (
    params: { url: string; file_name: string },
    callback?: (accepted: boolean) => void
  ) => void;
};

export async function triggerDocumentDownload(url: string, filename: string): Promise<void> {
  const tg =
    typeof window !== 'undefined'
      ? (window as unknown as { Telegram?: { WebApp?: TelegramDownloadFileWebApp } }).Telegram?.WebApp
      : undefined;

  if (tg && typeof tg.downloadFile === 'function') {
    let downloadFileFailed = false;
    const accepted = await new Promise<boolean>((resolve) => {
      try {
        tg.downloadFile!({ url, file_name: filename }, (ok) => resolve(!!ok));
      } catch {
        downloadFileFailed = true;
        resolve(false);
      }
    });
    // accepted=true — нативно скачано; callback(false) без исключения —
    // пользователь отменил скачивание, повторно через blob не качаем.
    if (accepted) return;
    if (!downloadFileFailed) return;
  }

  const resp = await fetch(url);
  if (!resp.ok) throw new Error('Не удалось получить файл');
  const blob = await resp.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
}
