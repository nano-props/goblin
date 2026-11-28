import { defineConfig } from 'vite'
import vueJsx from '@vitejs/plugin-vue-jsx'
import tailwind from '@tailwindcss/vite'
import path from 'node:path'

const serverHost = process.env.GOBLIN_SERVER_HOST?.trim() || '127.0.0.1'
const serverPort = process.env.GOBLIN_SERVER_PORT?.trim() || '32100'
const serverTarget = `http://${serverHost}:${serverPort}`

export default defineConfig(({ mode }) => ({
  plugins: [vueJsx(), tailwind()],
  root: path.resolve(import.meta.dirname, 'src/web'),
  // The app uses browser-history routes such as `/settings/general`.
  // Keep assets rooted at `/` so a refreshed deep link still loads
  // `/boot.js` and `/assets/...`, not `/settings/boot.js`.
  base: '/',
  resolve: {
    alias: {
      '#': path.resolve(import.meta.dirname, 'src'),
    },
  },
  server:
    mode === 'production'
      ? undefined
      : {
          proxy: {
            '/api': {
              target: serverTarget,
              changeOrigin: false,
            },
            '/ws': {
              target: serverTarget,
              changeOrigin: false,
              ws: true,
            },
          },
        },
  build: {
    chunkSizeWarningLimit: 1000,
    outDir: path.resolve(import.meta.dirname, 'dist/web'),
    emptyOutDir: true,
    sourcemap: mode === 'production' ? false : 'inline',
    rolldownOptions: {
      input: {
        index: path.resolve(import.meta.dirname, 'src/web/index.html'),
      },
    },
  },
}))
