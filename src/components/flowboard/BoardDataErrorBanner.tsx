/**
 * Баннер «доска недоступна» поверх доски.
 *
 * Почему баннер, а не экран ошибки: при сбое обновления прежние задачи
 * остаются в сторе и должны остаться на экране (иначе человек видит
 * «мои задачи исчезли» и начинает создавать их заново). Полноэкранная
 * ошибка остаётся для случая, когда показать нечего.
 */
export function BoardDataErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="fixed left-0 right-0 top-0 z-50 flex items-center justify-between gap-3 px-4 py-2"
      style={{
        backgroundColor: 'var(--color-accent-amber)',
        color: '#0A0A0A',
        fontFamily: 'var(--font-family-display)',
        fontSize: 'var(--text-body-sm)',
      }}
    >
      <span>{message}</span>
      {onRetry ? (
        <button
          onClick={onRetry}
          style={{
            fontFamily: 'var(--font-family-display)',
            fontSize: 'var(--text-body-sm)',
            fontWeight: 'var(--font-weight-medium)',
            color: 'var(--color-text-primary)',
            backgroundColor: 'var(--color-bg-surface)',
            border: 'none',
            borderRadius: 'var(--radius-flowboard-section)',
            padding: '4px 10px',
            cursor: 'pointer',
          }}
        >
          Повторить
        </button>
      ) : null}
    </div>
  );
}
