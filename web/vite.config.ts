import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: process.env.KUMO_WEB_OUT ?? '../server/internal/webui/dist', // embedded into the Go binary
    emptyOutDir: true,
    chunkSizeWarningLimit: 800,
    assetsInlineLimit: 0, // the CSP forbids data: scripts and fonts
  },
  server: { proxy: { '/api': process.env.KUMO_API ?? 'http://localhost:8090' } },
})
