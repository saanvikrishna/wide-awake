import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// The Forge custom UI bundle is built from src/frontend into dist/frontend.
// Relative imports reach into src/core so the local mock mode runs the exact
// same rules and services as the Forge runtime.
export default defineConfig({
  root: path.resolve(__dirname, 'src/frontend'),
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@core': path.resolve(__dirname, 'src/core'),
    },
  },
  server: {
    fs: {
      allow: [__dirname],
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist/frontend'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
});
