import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

/**
 * Базовый путь приложения. По умолчанию корень сайта («/»), но при размещении
 * в подпапке (например, GitHub Pages project site) можно собрать с APP_BASE:
 *   APP_BASE=/zvuk/ npm run build
 */
function normalizeBase(input: string | undefined): string {
  const trimmed = (input ?? '').trim().replace(/^\/+|\/+$/g, '')
  return trimmed ? `/${trimmed}/` : '/'
}

const base = normalizeBase(process.env.APP_BASE)
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export default defineConfig({
  base,
  plugins: [
    VitePWA({
      registerType: 'prompt',
      injectRegister: null,
      includeAssets: [
        'icons/favicon.svg',
        'icons/favicon-32.png',
        'icons/apple-touch-icon.png',
        'ffmpeg/VERSION.txt',
      ],
      manifest: {
        id: base,
        name: 'Звук из видео — MP3 и M4A',
        short_name: 'Звук',
        description:
          'Конвертируйте видео в MP3 или M4A, обрезайте звук и сохраняйте результат в «Файлы» прямо на iPhone. Без загрузки в облако.',
        lang: 'ru',
        dir: 'ltr',
        display: 'standalone',
        orientation: 'portrait-primary',
        start_url: base,
        scope: base,
        theme_color: '#080b0a',
        background_color: '#080b0a',
        categories: ['utilities', 'music', 'productivity'],
        icons: [
          {
            src: 'icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'icons/icon-maskable-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'maskable',
          },
          {
            src: 'icons/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,mjs,css,html,ico,png,svg,webmanifest,wasm,txt}'],
        maximumFileSizeToCacheInBytes: 40 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: false,
        navigateFallback: `${base}index.html`,
        navigateFallbackDenylist: [new RegExp(`^${escapeRegExp(base)}ffmpeg/`)],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 900,
  },
  server: {
    port: 5173,
  },
  preview: {
    port: 4173,
  },
})
