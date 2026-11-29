# Contributing

Use Node.js 24 and install the locked dependencies with `npm ci`. Make changes in `src/` and run `npm run check` before opening a pull request.

## Test a behavior change

1. Set up a small room or creep scenario in [`test/`](test/) using the mock engine in [`test/screeps.mjs`](test/screeps.mjs).
2. Assert the bot's intended action and include the edge case that motivated the change. The mock records intents and advances the tick when a test tells it to.
3. Run `npm test` while iterating and `npm run check` before submitting.

Include a description of the room setup, expected behavior, and observed behavior in bug reports. For performance changes, include the comparison window and relevant `stats()` or `cpu()` output. Keep generated bundles and local Screeps credentials out of commits.
