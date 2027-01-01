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

- Inventory item icons do not draw.
- The welcome screen is missing its banner and bottom scroll.
- Hitsplats display incorrectly.
- Map squares can fail to load when walking to the edge of the loaded area.
- Some clicks do not register.
- The world map loads its tiles slowly.
- Frame time is about twice the TypeScript release build at Lumbridge.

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

To have new accounts skip Tutorial Island and start in Lumbridge, create
`server/data/definitions/world.local.json` before starting the server:

```json
{ "plugins": { "TutorialIsland": false } }
```

New accounts then start without the tutorial's starter kit.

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

## License

BSD 2-Clause, the same as the code it is ported from. Copyright (c) 2022-2026, dennisdev and xrsps;
see [LICENSE](LICENSE). This project is not affiliated with or endorsed by Jagex.
