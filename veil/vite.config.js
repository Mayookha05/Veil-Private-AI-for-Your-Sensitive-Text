import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { rmSync, copyFileSync } from 'node:fs';

// Two builds from the same source:
//   npm run build      -> dist/      Chrome extension (side panel). Load unpacked.
//   npm run build:web  -> dist-web/  Hosted web app for Firebase Hosting.
// public/ (manifest.json, icons) is copied as-is.
export default defineConfig(({ mode }) => {
  const web = mode === 'web';
  const outDir = web ? 'dist-web' : 'dist';
  return {
    base: web ? '/' : './',
    build: {
      outDir,
      emptyOutDir: true,
      target: 'chrome139',
      sourcemap: true,
      modulePreload: false,
      chunkSizeWarningLimit: 1000, // Firebase SDKs are bundled; size doesn't matter here
      rollupOptions: {
        input: web
          ? { sidepanel: resolve(import.meta.dirname, 'sidepanel.html') }
          : {
              sidepanel: resolve(import.meta.dirname, 'sidepanel.html'),
              background: resolve(import.meta.dirname, 'src/background.js'),
            },
        output: {
          entryFileNames: (chunk) =>
            chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        },
      },
    },
    plugins: [
      {
        name: 'veil-web-cleanup',
        closeBundle() {
          // The web build doesn't need the extension manifest, and serves the panel as index.html.
          if (!web) return;
          rmSync(resolve(import.meta.dirname, outDir, 'manifest.json'), { force: true });
          copyFileSync(resolve(import.meta.dirname, outDir, 'sidepanel.html'), resolve(import.meta.dirname, outDir, 'index.html'));
        },
      },
    ],
  };
});
