import { defineConfig } from "vitest/config";

// One app port and one database: test files run one at a time.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 30_000, hookTimeout: 60_000 } });
