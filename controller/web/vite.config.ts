import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const controllerToken = process.env.CONTROLLER_API_TOKEN?.trim()

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3100',
        // The dev proxy adds the shared token so the dashboard never sees it.
        headers: controllerToken ? { 'x-controller-token': controllerToken } : undefined,
      },
    },
  },
})
