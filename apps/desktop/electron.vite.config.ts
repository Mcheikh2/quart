import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

// @quart/shared ships TS source, so it must be bundled (not externalized).
// Native modules (uiohook-napi, get-windows, sharp) stay external and are
// resolved from node_modules at runtime (asarUnpack in electron-builder.yml).
const bundled = { exclude: ['@quart/shared'] }

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(bundled)],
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
