# blood-tsps

The [TSPS](https://github.com/RSPSApp/tsps) browser client (WebGL path), ported from TypeScript to
[Blood](https://github.com/anomalyco/blood) and compiled to WebAssembly.

Game logic, rendering, interfaces, protocol and sound synthesis are Blood. A thin TypeScript layer
(`host/`) covers what WebAssembly cannot reach: the DOM, WebSocket, cache download, Web Audio and
Web Workers. The game server is the original TSPS server, unchanged.

## Status

Playable, not finished. Ported from upstream commit `3bfa0cde6a`: 938 of the 951 files in scope
(`porting/scope.txt`); the other 13 were dropped on purpose. Plugins, WebGPU, the map and cache
editors, and HD and weather modes are out of scope.

Known gaps against the TypeScript client (2027-01-01):

- Frame time in game is about 1.2 to 1.25 times the TypeScript release build, both on average and
  for the worst 1% of frames. Tab memory is slightly below the TypeScript build.
- Missing map squares at the edge of the loaded area have been reported but not reproduced.

## Requirements

Developed and tested on Windows 11 x64 with Chrome. Safari and mobile browsers are untested.

| Tool | Version | Notes |
|---|---|---|
| Blood | 0.0.29 | Found at `%LOCALAPPDATA%\Programs\Blood\bin\blood.exe`, or set `BLOOD_BIN` |
| Clang and `wasm-ld` | 23.1.7 | Put in `.toolchain\bin\`, or set `BLOOD_CC` and `BLOOD_WASM_LD` |
| Bun | 1.3 or later | Build, test and bundling |
| Node.js | 22.16 or later | Local web server and the TSPS server |
| TSPS reference tree | commit `3bfa0cde6a` | Supplies the server, game cache, shaders and public assets |

No game assets are stored in this repository.

## Setup

Clone TSPS next to this repository and start its server:

```powershell
git clone https://github.com/RSPSApp/tsps
cd tsps
git checkout 3bfa0cde6a
npm run setup
npm exec --yes --package @yarnpkg/cli-dist@4.12.0 -- yarn --cwd server ensure-cache
npm exec --yes --package @yarnpkg/cli-dist@4.12.0 -- yarn --cwd server dev
```

For testing, new accounts can skip Tutorial Island, the display-name screen, the character creator
and the Ironman choice. Before starting the server, copy `tools/server/SkipOnboarding.plugin.js`
from this repository to `server/plugins/imported/`, and create
`server/data/definitions/world.local.json`:

```json
{ "plugins": { "TutorialIsland": false }, "pluginConfig": { "SkipOnboarding:enabled": true } }
```

New accounts then start in Lumbridge without the tutorial's starter kit.

Tell the client where that tree is. The default is `D:/blood-tsps/tsps`:

```powershell
$env:TSPS_DIR = "C:/path/to/tsps"
```

## Build and play

```powershell
bun run build   # writes dist/
bun run serve   # http://localhost:3100
```

Open <http://localhost:3100> and log in. A new name creates an account on your local server.
`?username=<name>&password=<password>` in the address logs in automatically.

## Development

```powershell
bun run check    # blood check
bun run test     # blood test (needs the TSPS server cache)
bun run golden   # regenerate reference output from the TypeScript client
```

| Path | Holds |
|---|---|
| `pkg/tsps` | The client, one namespace per original TypeScript area |
| `pkg/js` | JavaScript number semantics, gl-matrix, Java random, xxhash |
| `pkg/gl` | WebGL2 service and a port of the PicoGL classes in use |
| `pkg/main_wasm`, `pkg/worker_wasm`, `pkg/synth_wasm` | Thin wasm shells: imports and exports |
| `host/` | Browser glue |
| `tools/` | Build, web server, golden and session replay scripts |
| `porting/` | Scope list and per-file status |

### Inspecting a running client

The page exposes the live client state as JSON in the browser console:

```js
__tsps.state()   // tick, camera, player, NPC animation frames, clicks, interfaces, varps, ...
__tsps.stats()   // tick and frame rates, pointer events, long tasks
__tsps.memory()  // WebAssembly memory per instance
```

### Sending a crash recording

The page always-on captures the recent session (network frames, pointer /
wheel / key input, and a state snapshot every 2 seconds) in a bounded ring
buffer (~11 MiB, preallocated; see `host/crash-capture.ts`). When the client
hits a fatal trap it automatically downloads a recording file named like
`tsps-crash-<time>-<seed>.json` and shows that name on the reload screen.
To save one by hand at any time, run this in the browser console:

```js
__tsps.saveRecording()   // downloads the recording, returns its file name
__tsps.captureStats()    // events retained, dropped frames, capture cost
```

Send that file with your crash report. A maintainer replays it with:

```powershell
bun tools/session/session.ts replay --recording tsps-crash-....json --kind blood --password <password>
```

(passwords are never stored in a recording; supply the account password
again if the recorded session logged in). The recording contains the
session's network frames, so treat it like a session dump and only share
it with the maintainers. Replays are exact for outbound bytes and interval
state within the tolerances in `tools/session/session.ts`; worker clocks
and real randomness outside the main thread's seeded `Math.random` are not
reproduced. `?capture=0` in the page URL turns capture off.

## License

BSD 2-Clause, the same as the code it is ported from. Copyright (c) 2022-2026, dennisdev and xrsps;
see [LICENSE](LICENSE). This project is not affiliated with or endorsed by Jagex.
