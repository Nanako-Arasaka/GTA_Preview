import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/stream': { target: 'ws://127.0.0.1:9001', ws: true },
    },
  },
});
