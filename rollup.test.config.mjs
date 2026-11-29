// Test bundle for `npm test`: test/entry.mjs → test/.bundle/bot.cjs (gitignored).
// Tests write under test/.bundle; the separate Steam checkout owns the live sync file.
import typescript from "@rollup/plugin-typescript";

export default {
  input: "test/entry.mjs",
  output: { file: "test/.bundle/bot.cjs", format: "cjs", exports: "named", sourcemap: false },
  plugins: [typescript({ tsconfig: "./tsconfig.json", noEmitOnError: true })],
};
