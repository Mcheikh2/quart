import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** The window's page. Tauri opens this server in development and packs `dist/` into the app. */
export default defineConfig({
  root: fileURLToPath(new URL('ui', import.meta.url)),
  plugins: [react()],
  clearScreen: false,
  server: { host: '127.0.0.1', port: 3250, strictPort: true },
  build: { outDir: '../dist', emptyOutDir: true, target: 'chrome120' },
})
