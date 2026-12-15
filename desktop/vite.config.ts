import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const sdk = fileURLToPath(new URL('../sdk/src', import.meta.url))

// A static build bundled into the app (Tauri serves `dist/`). The sdk client is imported from its sources.
export default defineConfig({
  clearScreen: false,
  resolve: { alias: { '@agentloft/sdk': sdk } },
  server: { port: 1420, strictPort: true, fs: { allow: ['..'] } },
  build: { target: 'safari17', outDir: 'dist', emptyOutDir: true },
})
