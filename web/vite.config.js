import { defineConfig } from 'vite';

// Relative base: the bundle is served from the Android asset loader as well as from any web path.
export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: {
    target: 'es2020',
    outDir: 'dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1500,
  },
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
});
