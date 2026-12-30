import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf-8'));

/**
 * Web mode (`npm start`): the page gets the APILIX_ACCESS_TOKEN the server was started with. In the page and nowhere
 * else: do not use `define` for it. Dev server only, never in a build.
 */
const devToken = (): Plugin => ({
  name: 'apilix-dev-token',
  apply: 'serve',
  transformIndexHtml: () => (process.env.APILIX_ACCESS_TOKEN
    ? [{ tag: 'meta', attrs: { name: 'apilix-access-token', content: process.env.APILIX_ACCESS_TOKEN }, injectTo: 'head' as const }]
    : []),
});

export default defineConfig(({ command, mode }) => {
  // VITE_APILIX_LIGHT=1: the web version without a server (see src/light). Read like the page does: shell variable or .env file.
  const light = (process.env.VITE_APILIX_LIGHT ?? loadEnv(mode, __dirname, 'VITE_').VITE_APILIX_LIGHT) === '1';
  if (light && command === 'serve') {
    // The engine and Runner load CommonJS files of the core package; the dev server does not bundle them for the browser ("require is not defined").
    console.warn('[apilix] VITE_APILIX_LIGHT=1 is for `vite build`. In dev the browser script engine and Runner do not load: build it and use `vite preview`.');
  }
  return {
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: [
      { find: '@apilix/core/types', replacement: resolve(__dirname, '../core/types/index.ts') },
      // csv-parse: the fallback path of @apilix/core is for the packaged CLI, the package export is the one to use
      { find: /^csv-parse\/dist\/cjs\/sync\.cjs$/, replacement: 'csv-parse/sync' },
      ...(light ? [
        // The browser script engine and Runner (light mode) bundle the real script runtime and collection runner:
        // Node's own modules are replaced.
        { find: /^\.\/realm(\.js)?$/, replacement: resolve(__dirname, 'src/light/shims/realm.ts') },
        { find: /^https$/, replacement: resolve(__dirname, 'src/light/shims/https.ts') },
        { find: /^\.\/connections(\.js)?$/, replacement: resolve(__dirname, 'src/light/shims/connections.ts') },
        { find: /^crypto$/, replacement: resolve(__dirname, 'src/light/shims/crypto.ts') },
        // ... and the collection runner, which asks for the HTTP engine by relative path
        { find: /^\.\/request-engine(\.js)?$/, replacement: resolve(__dirname, 'src/light/shims/requestEngine.ts') },
        // ... and the flow runner, for its Script block (the Worker asks for the real one by the name of the package)
        { find: /^\.\/script-runtime(\.js)?$/, replacement: resolve(__dirname, 'src/light/shims/scriptRuntime.ts') },
        { find: /^node:(path|worker_threads)$/, replacement: resolve(__dirname, 'src/light/shims/empty.ts') },
      ] : [
        // every other build (desktop app, local web app) leaves the light engine out: it is never loaded there
        { find: /^\.\/light\/(webEngine|webRunner)$/, replacement: resolve(__dirname, 'src/light/shims/disabled.ts') },
      ]),
    ],
  },
  plugins: [react(), devToken()],
  worker: { format: 'es' },
  base: './',
  build: {
    chunkSizeWarningLimit: 700,
    commonjsOptions: {
      include: [/packages\/core/, /node_modules/],
    },
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom'],
          'vendor-libs': ['axios', 'js-yaml', 'marked'],
        },
      },
    },
  },
  optimizeDeps: {
    include: ['@apilix/core/variable-resolver', '@apilix/core/schema-rules', '@apilix/core/rerun-select', '@apilix/core/run-diff', '@apilix/core/budgets', '@apilix/core/run-presets', '@apilix/core/flow-model', '@apilix/core/flow-data', '@apilix/core/flow-package', '@apilix/core/flow-n8n', '@apilix/core/flow-layout', '@apilix/core/redact', '@apilix/core/run-tags', '@apilix/core/runner-reporters', '@apilix/core/run-report-html', '@apilix/core/run-flaky', '@apilix/core/openapi-coverage', '@apilix/core/openapi-diff', '@apilix/core/openapi-mock', '@apilix/core/assertions', '@apilix/core/xml-object', '@apilix/core/assertion-convert', '@apilix/core/monitor-alerts', '@apilix/core/domain-allowlist', '@apilix/core/stored-secrets', '@apilix/core/docs'],
    // These workspace packages change with branch switches; a stale prebundle gives "x is not a function" at runtime.
    force: true,
  },
  server: {
    port: 5173,
    // no other site reads the page (it holds the access token), not even one served on localhost
    cors: false,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        // Forward a client abort (Cancel on an AI call) to the API server so it can release its lock and stop the provider call.
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, _req, res) => {
            res.on('close', () => { if (!res.writableEnded) proxyReq.destroy(); });
          });
        },
      },
    },
  },
  };
});
