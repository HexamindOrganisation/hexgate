import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/node.ts"],
  format: ["esm", "cjs"],
  target: "node20",
  platform: "node",
  dts: true,
  sourcemap: true,
  clean: true,
  // Both entry points share one chunk, so `@hexgate/sdk` and `@hexgate/sdk/node`
  // hand out the same classes (`instanceof PolicySourceError` works across them).
  splitting: true,
});
