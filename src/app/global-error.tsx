'use client';

import { ErrorScreen } from '@/components/shared/ErrorScreen';

// Срабатывает, когда падает сам корневой layout (providers). Своя оболочка
// <html>, потому что layout в этот момент не отрисован.
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="ru">
      <body style={{ margin: 0, backgroundColor: '#0A0A0A' }}>
        <ErrorScreen error={error} reset={reset} />
      </body>
    </html>
  );
}
