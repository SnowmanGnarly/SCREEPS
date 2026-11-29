# Operations

## Build and deploy

Run `npm ci` once and `npm run build` after source changes. Rollup writes the CommonJS bundle to `dist/main.js`.

### Steam desktop client

Open your intended code branch and use **Open local folder** in the Script panel. Copy `dist/main.js` into that folder as `main.js`. The desktop client can sync that file to the selected branch, so verify the branch before copying it.

### API upload

1. Copy [`screeps.json.example`](../screeps.json.example) to `screeps.json` and enter your own Screeps auth token and branch.
2. Run `npm run push` to check and upload the build to the configured branch. To choose a branch explicitly, use `npm run push -- bot`, replacing `bot` with the intended branch name.
3. Verify the branch is active in the Screeps client. The upload script writes the `main` module on the selected branch.

Keep your token in your local configuration. Git ignores both `screeps.json` and `screeps.env`. The GitHub workflow type-checks, tests, and builds the project using no Screeps credentials.

## Diagnose a room

| Symptom | What to check |
| --- | --- |
| Terminal construction is paused | Funding starts at 20,000 storage energy and pauses below 15,000. Check the storage trend with `stats("W1N1", 10)`. |
| Ramparts hover around 5,000 hits | That is the emergency threshold. With enough reserve, towers reinforce toward 25,000 core and 15,000 perimeter hits, then work toward higher targets when storage has a surplus. |
| Labs are idle | Run `labs("W1N1")`. Site planning needs a terminal and 35,000 storage energy. A reaction needs three correctly positioned labs and a stocked pair of reagents. |
| Remote energy is low | Compare `remote in`, `remote net after spawns`, and `loaded return` in `stats()`. The net figure covers telemetry windows that recorded remote spawn costs. |
| Expansion is paused | Run `scoutClaims()` to see viable candidates and `claimRoom()` to see the current target. `claimRoom("W1N1")` sets an example target and `claimRoom(null)` clears it. |

Adjust the thresholds in [`src/config.ts`](../src/config.ts). Use the same telemetry window length when comparing two deployments.
