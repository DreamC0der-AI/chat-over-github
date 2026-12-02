import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// Two pages: the public front page at / (index.html, plain TypeScript) and the app at /app/
// (app/index.html, React). The app's entry keeps the name index-HASH.js: the service worker
// (public/sw.js), the new-version check (lib/update-check.ts) and the deploy's keep-old-assets.mjs
// find the app's build by that name.
export default defineConfig(({ mode }) => ({
  plugins: [react(), preloadAppFromFront()],
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 2000,
    // No shared polyfill chunk: the app's page stays one entry script, as the service worker expects.
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: { index: resolve(__dirname, 'app/index.html'), front: resolve(__dirname, 'index.html') },
    },
    ...(mode === 'mock' ? {} : { outDir: '../worker/public', emptyOutDir: true }),
  },
  esbuild: { target: 'es2022' },
  optimizeDeps: { esbuildOptions: { target: 'es2022' } },
}));

/**
 * The front page names the app's current bundle (a modulepreload, which fetches but doesn't run
 * it). "Enter app" then opens faster, and an app tab from before the move to /app/ (it checks
 * "/" for a newer build) still learns about new versions.
 */
function preloadAppFromFront(): Plugin {
  return {
    name: 'preload-app-from-front',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!ctx.bundle || ctx.filename !== resolve(__dirname, 'index.html')) return html;
        const app = Object.values(ctx.bundle).find((c) => c.type === 'chunk' && c.isEntry && c.name === 'index');
        return app ? html.replace('</head>', `  <link rel="modulepreload" href="/${app.fileName}">\n  </head>`) : html;
      },
    },
  };
}
