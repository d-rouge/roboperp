import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    proxy: {
      // Same-origin API calls: in development Vite forwards `/api` to Nest,
      // which serves both the dashboard and the API in production.
      '/api': {
        target: 'http://127.0.0.1:3100',
      },
    },
  },
})
