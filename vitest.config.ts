import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Integration tests spawn real git worktrees and tsc; allow extra headroom on Windows CI.
    testTimeout: 240_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
