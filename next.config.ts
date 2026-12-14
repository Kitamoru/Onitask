import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // SHA сборки вшивается в клиентский бандл: по нему видно, какой бандл
  // реально работает у пользователя (старый WebView после деплоя держит
  // прежний). Значение — на этапе сборки, поэтому переменная должна быть
  // статической.
  env: {
    NEXT_PUBLIC_BUILD_SHA: process.env.VERCEL_GIT_COMMIT_SHA || 'local',
  },
  // ── Rendering strategy for Telegram Web App ──────────────────────────
  // TWA apps are fully client-driven: Telegram SDK (window.Telegram)
  // doesn't exist on server, so we avoid full SSR.
  //
  // Best practice: CSR shell + streaming Suspense for data fetches.
  // Auth routes must NOT use ISR (Set-Cookie caching issues).
  experimental: {
    // Optimize bundle size by tree-shaking these packages
    optimizePackageImports: [
      '@supabase/ssr',
      '@supabase/supabase-js',
      'lucide-react',
      '@tabler/icons-react',
      'date-fns',
      '@tanstack/react-query',
    ],
  },
  // Linting is run separately via `npm run lint` using eslint.config.mjs.
};

export default nextConfig;