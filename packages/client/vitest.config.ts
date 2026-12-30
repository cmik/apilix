import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

export default defineConfig({
  resolve: {
    alias: [
      { find: '@apilix/core/types', replacement: resolve(__dirname, '../core/types/index.ts') },
      { find: '@apilix/core/variable-resolver', replacement: resolve(__dirname, '../core/src/variable-resolver.js') },
      { find: '@apilix/core/schema-rules', replacement: resolve(__dirname, '../core/src/schema-rules.js') },
      { find: '@apilix/core/rerun-select', replacement: resolve(__dirname, '../core/src/rerun-select.js') },
      { find: '@apilix/core/run-diff', replacement: resolve(__dirname, '../core/src/run-diff.js') },
      { find: '@apilix/core/budgets', replacement: resolve(__dirname, '../core/src/budgets.js') },
      { find: '@apilix/core/run-presets', replacement: resolve(__dirname, '../core/src/run-presets.js') },
      { find: '@apilix/core/flow-model', replacement: resolve(__dirname, '../core/src/flow-model.js') },
      { find: '@apilix/core/flow-data-runner', replacement: resolve(__dirname, '../core/src/flow-data-runner.js') },
      { find: '@apilix/core/flow-data', replacement: resolve(__dirname, '../core/src/flow-data.js') },
      { find: '@apilix/core/redact', replacement: resolve(__dirname, '../core/src/docs/doc-redact.js') },
      { find: '@apilix/core/flow-n8n', replacement: resolve(__dirname, '../core/src/flow-n8n.js') },
      { find: '@apilix/core/flow-package', replacement: resolve(__dirname, '../core/src/flow-package.js') },
      { find: '@apilix/core/flow-layout', replacement: resolve(__dirname, '../core/src/flow-layout.js') },
      { find: '@apilix/core/run-tags', replacement: resolve(__dirname, '../core/src/run-tags.js') },
      { find: '@apilix/core/runner-reporters', replacement: resolve(__dirname, '../core/src/runner-reporters.js') },
      { find: '@apilix/core/run-report-html', replacement: resolve(__dirname, '../core/src/run-report-html.js') },
      { find: '@apilix/core/run-flaky', replacement: resolve(__dirname, '../core/src/run-flaky.js') },
      { find: '@apilix/core/openapi-coverage', replacement: resolve(__dirname, '../core/src/openapi-coverage.js') },
      { find: '@apilix/core/openapi-diff', replacement: resolve(__dirname, '../core/src/openapi-diff.js') },
      { find: '@apilix/core/openapi-mock', replacement: resolve(__dirname, '../core/src/openapi-mock.js') },
      { find: '@apilix/core/assertions', replacement: resolve(__dirname, '../core/src/assertions.js') },
      { find: '@apilix/core/xml-object', replacement: resolve(__dirname, '../core/src/xml-object.js') },
      { find: '@apilix/core/assertion-convert', replacement: resolve(__dirname, '../core/src/assertion-convert.js') },
      { find: '@apilix/core/monitor-alerts', replacement: resolve(__dirname, '../core/src/monitor-alerts.js') },
      { find: '@apilix/core/domain-allowlist', replacement: resolve(__dirname, '../core/src/domain-allowlist.js') },
      { find: '@apilix/core/stored-secrets', replacement: resolve(__dirname, '../core/src/stored-secrets.js') },
      { find: '@apilix/core/docs', replacement: resolve(__dirname, '../core/src/docs/index.js') },
      // the browser Runner (light mode): the real collection runner, fed by the browser engine
      { find: '@apilix/core/collection-runner', replacement: resolve(__dirname, '../core/src/collection-runner.js') },
      { find: '@apilix/core/flow-runner', replacement: resolve(__dirname, '../core/src/flow-runner.js') },
      { find: '@apilix/core/flatten-items', replacement: resolve(__dirname, '../core/src/flatten-items.js') },
      { find: /^\.\/request-engine(\.js)?$/, replacement: resolve(__dirname, 'src/light/shims/requestEngine.ts') },
      { find: '@apilix/core', replacement: resolve(__dirname, '../core/src/index.js') },
    ],
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      thresholds: {
        statements: 44,
        branches: 39,
        functions: 43,
        lines: 46,
      },
    },
  },
});
