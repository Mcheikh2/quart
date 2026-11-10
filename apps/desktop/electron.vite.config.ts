import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { buildDefines } from './src/main/config/app-config'

// @quart/shared ships TS source, so it must be bundled (not externalized).
// Native modules (uiohook-napi, get-windows, sharp) stay external and are
// resolved from node_modules at runtime (asarUnpack in electron-builder.yml).
const bundled = { exclude: ['@quart/shared'] }

/**
 * Fixed in the build: the default server address (`QUART_API_URL`), the update feed
 * (`QUART_UPDATE_URL`) and the seller's contact address shown to a suspended company
 * (`QUART_SELLER_CONTACT`; Plan 3 moves it to `/me`). A non-https address fails the build.
 */
const defines = buildDefines(process.env)

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(bundled)],
    define: defines,
    build: { rollupOptions: { input: { index: resolve('src/main/index.ts') } } }
  },
  preload: {
    plugins: [externalizeDepsPlugin(bundled)],
    build: {
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') },
        // sandboxed preload scripts must be CommonJS
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    plugins: [react()]
  }
})
