import { defineConfig } from "tsdown"

export default defineConfig({
  entry: ["src/index.ts", "src/testing.ts", "src/cli.ts"],
  format: "esm",
  platform: "node",
  dts: { entry: ["src/index.ts", "src/testing.ts"] },
  exports: {
    exclude: ["cli"],
    bin: "./src/cli.ts",
  },
  publint: true,
  attw: {
    profile: "esm-only",
  },
})
