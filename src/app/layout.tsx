import type { Viewport, Metadata } from "next";
import { Geist_Mono } from "next/font/google";
// PERF-01: self-hosted Inter (variable, оси wght+opsz) вместо блокирующего
// стороннего @import Google Fonts. Файлы отдаются с того же origin → immutable-кэш
// и никакого внешнего CSS на критическом пути первого рендера.
import "@fontsource-variable/inter/opsz.css";
import "./globals.css";
import Script from "next/script";
import { AiTaskCreator } from "@/components/shared/AiTaskCreator";
import { buildReloadBootstrapScript } from "@/lib/reloadBootstrap";
import { BUILD_SHA } from "@/lib/buildInfo";
import { TelegramThemeProvider } from "@/components/shared/TelegramThemeProvider";
import { TelegramProvider } from "@/components/shared/TelegramProvider";
import { TelegramAuthProvider } from "@/hooks/useTelegramAuth";
import { AuthLoader } from "@/components/shared/AuthLoader";
import { DataProvider } from "@/contexts/DataContext";
import { QueryProviders } from "./providers";

// PERF-01: Geist Sans убран. UI-шрифт — Inter (--font-family-base), класс
// font-sans/font-geist-sans в разметке не используется, значит preload этих
// woff2 только тратил критический путь. Geist Mono оставлен (font-mono в UI).
const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: 'cover',
  // Omnidesign: Onitask is dark-only by design; lock native browser controls
  // (scrollbars, inputs) to dark regardless of Telegram's light/dark theme.
  colorScheme: 'dark',
};

export const metadata: Metadata = {
  title: {
    default: 'Onitask — AI-Native Control Plane',
    template: '%s | Onitask',
  },
  description: 'Гибридное управление задачами для команд людей и AI-агентов',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistMono.variable} h-full antialiased`}
      // Add tg-webapp class when running inside Telegram for CSS targeting
      suppressHydrationWarning
    >
      <head>
        {/* PERF-03: без preconnect браузер платит DNS+TLS до telegram.org
            синхронно на пути загрузки SDK. Viewport задан через
            `export const viewport` выше — дублирующий <meta> убран. */}
        <link rel="preconnect" href="https://telegram.org" crossOrigin="anonymous" />
        {/* Аватар в /settings приходит с CDN Telegram (t.me/i/userpic/...) —
            это ДРУГОЙ origin, чем telegram.org выше, поэтому соединение к
            нему открывалось только в момент mount <img>: DNS+TCP+TLS
            синхронно на критическом пути (+100…400 мс из РФ). Без
            crossOrigin — картинка грузится в режиме no-cors, и preconnect с
            crossOrigin="anonymous" открыл бы второе соединение вместо
            переиспользования первого. */}
        <link rel="preconnect" href="https://t.me" />
        <link rel="dns-prefetch" href="https://t.me" />
        {/* Восстановление после деплоя — В HTML, а не в чанке приложения.
            После деплоя Vercel удаляет чанки прежнего бандла; логика
            перезагрузки, жившая в компоненте, сама оказывалась удалена, и
            перезагрузиться было нечем (чёрный экран). Inline-скрипт живёт в
            документе, который переживает деплой, и срабатывает до загрузки
            чанков. Подробности — src/lib/reloadBootstrap.ts. */}
        <script dangerouslySetInnerHTML={{ __html: buildReloadBootstrapScript(BUILD_SHA) }} />
      </head>
      {/* PERF-03: SDK грузится afterInteractive — не блокирует рендер и гидратацию.
          Готовность SDK/initData теперь ожидается явно (waitForInitData в
          useTelegramAuth), поэтому гонки «SDK ещё не загрузился, а хук уже читает
          window.Telegram» больше нет (она давала ложный экран not_in_twa). */}
      <Script
        src="https://telegram.org/js/telegram-web-app.js"
        strategy="afterInteractive"
      />
      <body className="flex flex-col bg-primary-dark text-text-primary min-h-dvh">
        <QueryProviders>
          {/* Префетч очереди «Требует внимания» живёт на страницах (/boards,
              /flowboard): он нужен рядом с виджетом, а в layout тянул бы
              лишний тяжёлый запрос ко всем экранам подряд. */}
          <TelegramAuthProvider>
            <TelegramProvider>
              <TelegramThemeProvider>
                <DataProvider>
                  <AuthLoader>
                    {children}
                  </AuthLoader>

                  <AiTaskCreator />
                </DataProvider>
              </TelegramThemeProvider>
            </TelegramProvider>
          </TelegramAuthProvider>
        </QueryProviders>
      </body>
    </html>
  );
}
