import { defineConfig, configDefaults } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    clearMocks: true,
    fileParallelism: false,
    include: ['tests/**/*.test.js'],
    // The first import of the server and its plugins is slow on a loaded
    // machine; hooks get more than the 10 s default.
    hookTimeout: 60000,
    coverage: {
      provider: 'v8',
      reportsDirectory: './coverage',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.js'],
      // Every line, function, branch and statement of the worker is new code
      // (plan 8): 95 across the repository.
      thresholds: {
        lines: 95,
        functions: 95,
        branches: 95,
        statements: 95
      },
      exclude: [...configDefaults.exclude, 'coverage']
    },
    setupFiles: ['.vite/setup-files.js']
  }
})
