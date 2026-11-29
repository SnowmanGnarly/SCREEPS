# Changelog

## 0.2.0 · Modular deployment

- The Screeps Script panel can show separate modules for room managers, creep roles, and utilities. The generated main module loads the tick entry point.
- The build produces the flat module set in `dist/modules/` and a single-file fallback in `dist/main.js`.
- `npm run push` uploads the module set by default. Use `npm run push -- --single` for the single-file format.
- The test suite runs against both formats and checks the production entry point after a simulated global reset.
