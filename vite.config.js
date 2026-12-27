import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// https://vite.dev/config/
export default defineConfig({
  base: '/SERGRadio/',
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['logo.svg'],
      workbox: {
        clientsClaim: true,
        skipWaiting: true,
        runtimeCaching: [
          {
            urlPattern: /\/tracks_web\/.*\.m4a(\?.*)?$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'sergradio-track-buffer',
              cacheableResponse: { statuses: [200] },
              rangeRequests: true,
              expiration: {
                maxEntries: 2,
                maxAgeSeconds: 60 * 60 * 24
              }
            }
          }
        ]
      },
      manifest: {
        name: 'SERGRadio',
        short_name: 'SERGRadio',
        description: 'World Class DJ Mixes by @SERG. Electronic, House, and exclusive sets streaming 24/7.',
        theme_color: '#2563eb',
        background_color: '#080c10',
        display: 'standalone',
        start_url: '.',
        icons: [
          {
            src: 'logo.svg',
            sizes: '512x512',
            type: 'image/svg+xml',
            purpose: 'any maskable'
          }
        ]
      }
    })
  ],
})
