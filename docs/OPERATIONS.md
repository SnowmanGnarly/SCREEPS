# Operations

## Build and deploy

Run `npm ci` once and `npm run build` after source changes. The build writes a flat Screeps module set under `dist/modules/` and a single-file CommonJS fallback at `dist/main.js`.

### Steam desktop client

1. Open a test branch in the Script panel and choose **Open local folder**.
2. Copy **all** JavaScript files from inside `dist/modules/` into the branch folder, keeping them at its root. If choosing the fallback, copy only `dist/main.js` to a clean branch folder.
3. Confirm that the Script panel shows `main`, `module_loader`, and named files such as `kernel_LabManager`. Test the branch in the simulator and watch the Console through startup before selecting it for the live World.

The client may sync changes immediately. Copy to a fresh test branch so an incomplete module set cannot replace the code running your rooms.

### API upload

1. Copy [`screeps.json.example`](../screeps.json.example) to `screeps.json`, then enter your own Screeps auth token and target branch.
2. Run `npm run push -- preview` to test the build and upload the module set to the example branch `preview`. Run `npm run push -- preview --single` to upload the single-file fallback to the same branch.
3. Open the branch in the client and run it in the simulator. Uploading code and selecting the active World branch are separate operations.

Git ignores both `screeps.json` and `screeps.env`. The GitHub workflow runs both deployment formats without Screeps credentials and publishes a downloadable build after the checks pass.

## Diagnose a room

| Symptom | What to check |
| --- | --- |
| Terminal construction is paused | Funding starts at 20,000 storage energy and pauses below 15,000. Check the storage trend with `stats("W1N1", 10)`. |
| Ramparts hover around 5,000 hits | That is the emergency threshold. With enough reserve, towers reinforce toward 25,000 core and 15,000 perimeter hits, then work toward higher targets when storage has a surplus. |
| Labs are idle | Run `labs("W1N1")`. Site planning needs a terminal and 35,000 storage energy. A reaction needs three correctly positioned labs and a stocked pair of reagents. |
| Remote energy is low | Compare `remote in`, `remote net after spawns`, and `loaded return` in `stats()`. The net figure covers telemetry windows that recorded remote spawn costs. |
| Expansion is paused | Run `scoutClaims()` to see viable candidates and `claimRoom()` to see the current target. `claimRoom("W1N1")` sets an example target and `claimRoom(null)` clears it. |

Adjust the thresholds in [`src/config.ts`](../src/config.ts). Use the same telemetry window length when comparing two deployments.
