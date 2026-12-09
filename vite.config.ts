import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

const readOnlyPostPaths = new Set([
  '/api/auth/login',
  '/api/auth/logout',
  '/api/agenda/companies/filter-options',
  '/api/agenda/companies/page',
  '/api/agenda/empresas/preview',
  '/api/agenda/supervisor-visit-data',
  '/api/dashboard/companies/lookup',
  '/api/system-news/page',
])

const localProductionReadOnlyPlugin = (): Plugin => ({
  name: 'local-production-read-only',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const method = request.method?.toUpperCase()
      const path = request.url?.split('?')[0]
      if (!path?.startsWith('/api/')) return next()

      const writesBusinessData = method === 'PUT' || method === 'PATCH' || method === 'DELETE'
      const postIsNotReadOnly = method === 'POST' && !readOnlyPostPaths.has(path)
      if (!writesBusinessData && !postIsNotReadOnly) return next()

      response.statusCode = 403
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      response.end(JSON.stringify({
        code: 'LOCAL_READ_ONLY',
        message: 'O preview local bloqueia operações de gravação na API de produção.',
      }))
    })
  },
})

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const nativeApiTarget = env.VITE_NATIVE_API_TARGET || 'http://127.0.0.1:3000'
  const nativeApiOrigin = env.VITE_NATIVE_API_ORIGIN || 'http://127.0.0.1:5173'

  return {
    envPrefix: ['VITE_'],
    server: {
      proxy: {
        '/api': {
          target: nativeApiTarget,
          changeOrigin: true,
          secure: true,
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyRequest) => {
              proxyRequest.setHeader('origin', nativeApiOrigin)
            })
          },
        },
        '/health': {
          target: nativeApiTarget,
          changeOrigin: true,
          secure: true,
        },
      },
    },
    plugins: [
      localProductionReadOnlyPlugin(),
      tailwindcss(),
      react(),
      VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [
        'favicon-v4.ico',
        'favicon-pin.svg',
        'favicon-16x16-v4.png',
        'favicon-32x32-v4.png',
        'apple-touch-icon-v4.png',
        'pin-192x192-v4.png',
        'pin-512x512-v4.png',
      ],
      manifest: {
        id: '/?app=odontoart-agenda-v4',
        name: 'Odontoart Agenda+',
        short_name: 'Odontoart',
        description: 'Gestao interna de agenda e rotas comerciais',
        lang: 'pt-BR',
        theme_color: '#0c6f3d',
        background_color: '#f3fbf6',
        display: 'standalone',
        scope: '/',
        start_url: '/?source=pwa-v4',
        icons: [
          {
            src: '/pin-192x192-v4.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/pin-512x512-v4.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/pin-512x512-v4.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable any',
          },
        ],
      },
      devOptions: {
        enabled: false,
      },
      workbox: {
        maximumFileSizeToCacheInBytes: 2 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        navigateFallbackAllowlist: [/^\/.*$/],
      },
      }),
    ],
  }
})
