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
- `cc_sethttpsprite` (1129) still drops the URL. Java stores it on the widget and draws the
  fetched image ahead of the sprite id (`Interpreter.java:4545`, `ui/Widget.java:965`, `:1337`,
  `:3276`; `crm/UrlSprite.java:18-55`); porting it needs a per-widget URL sprite path beside the
  existing sprite-override image loader.

Divergences from the TypeScript client, following the Java client (rev 243) instead:

- Instanced (REBUILD_REGION) scenes no longer invent terrain for empty chunks: they keep flat
  zero heights with no invented edge smoothing or occlusion, as Java builds only from loaded
  region data (`MapLoaderStateSnapshot.java:65-68`, `Client.java:18111`). The TypeScript
  client's `fillMissingTerrain` (`SceneBuilder.ts:2269`) smoothed the edges of instanced
  areas over with copied neighbour heights. Normal map loading is unchanged.
- An unknown opcode in a batched server message still stalls the batch, as in the TypeScript
  client. Java frames every packet by its table length and keeps dispatching
  (`Client.java:4790-4791`), but that table is Java's wire; on this server the client's
  length table is identical to the server's (`common/packets/ServerPacketId.ts` and the
  server's `ServerPackets.ts`: 108 opcodes, 107 lengths), so an opcode outside it cannot
  come from the server and cannot be framed by any length this client could trust.
- The renderer now starts at the stored screen brightness: `create_renderer` seeds the gamma
  from the saved setting, as the TS field initializer does (`GameRenderer.ts:805`; Java keeps
  the same value as `Preferences.brightnessDouble`, applied as `pow(rgb, brightness)` in
  `Rasterizer3D.java:111`). The seed call existed but was never invoked, so the scene gamma
  stayed at 1.0 while the palette and slider followed the stored value.
- Player colour override now applies: the update-mask `0x200` tint is packed while the client
  cycle is inside its `[startCycle, endCycle)` window, as Java gates it on `Client.gameCycle`
  (`Actor.isColorOverrideActive`, `Actor.java:890`; applied to the whole composed model in
  `Player.getModelRaw`, `Player.java:708`). (TS differs: `PlayerRenderer.ts:2228` reads
  `(osrsClient as any).clientCycle`, a field `OsrsClient` never defines, so its cycle is always
  0 and the tint never shows.)
- Reference-table CRC and revision fields are read sequentially from the decode cursor, as
  Java's `Buffer.readInt` does (`IndexDataBase.decodeIndex`, `IndexDataBase.java:1039` and
  `:1057`, with the size pairs between them at `:1048`). (TS differs: `ReferenceTable.ts:108`
  and `:115` open `DataView`s on `buffer.data.buffer` at `buffer.offset`, ignoring the typed
  array's own `byteOffset`, so a table arriving as a subarray of a larger buffer — an
  uncompressed container's `readBytes` — gets CRC/revision windows shifted by that offset.)
- The packet writer now flushes at the end of every 20 ms client tick, as Java flushes inside
  `doCycleLoggedIn` (`packetWriter.flush()`, `Client.java:3992`), instead of once after a
  whole batch of due ticks (TS `runClientTicks` calls `flushPackets()` after its loop,
  `OsrsClient.ts:7495`). Queued packets (game clicks, widget actions) no longer wait out a
  catch-up batch of up to 50 ticks after a suspend.
- NPC facing/rotation now runs on the client tick for every linked NPC, as Java orients all
  NPCs each cycle (`Actor.updateActorOrientation`, `ClanSettingsSetOwnerOp.java:47`, called
  from `Client.java:3618`). TS ran it from the frame loop (`tick3`) only for NPCs of
  visible map squares, so off-view NPCs never turned and rotation lagged the client cycle.
- The remember-username script ops (3143/3144) now store and read the login flag instead of
  discarding the set and always answering 1 (`rs/cs2/handlers/ClientOps.ts:857-861`). Turning
  it off also forgets the remembered login for the current server, as Java clears
  `Preferences.rememberedUsername` (`Interpreter.java:2844-2860`).
- Gradient bottom transparency round-trips through the widget: `cc_setblendtrans` (1124) /
  `if_setblendtrans` (2124) write `transparencyBottom` and `cc_getblendtrans` (1610) /
  `if_getblendtrans` (2610) read it back, instead of TS's neutral -1 and dropped sets
  (`UnsupportedOps.ts:21`, `:28`; Java `Interpreter.java:4514`, `:6788`, `:9285`, the if_
  setter riding the `opcode -= 1000` normalization at `:4285`). Rev 243 has no top-transparency
  field — the gradient's top alpha is `opacity` — and mode-2 fills already shade from
  `255 - opacity` to `255 - transparencyBottom`, as Java's `fillRectangleGradientAlpha` does
  (`dash3d/WidgetRenderer.java:644-654`).
- Text widgets can be ellipsis-clipped to their box: `cc_settexttruncate` (1153) /
  `if_settexttruncate` (2153) set the flag (text widgets only, as Java guards on type 4) and
  the text renderer trims over-wide lines and drops lines past the box height with "...",
  as Java's `FontTypeFace.drawLines`/`callTrim_Ba` does (`Interpreter.java:4785-4791`,
  `FontTypeFace.java:778-813`, `:532-637`); `cc_gettexttruncated` (1154) /
  `if_gettexttruncated` (2154) report whether the text would clip
  (`Interpreter.java:4792-4811`). TS popped and dropped both (`UnsupportedOps.ts:18`, `:30`).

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

### Comparing with the Java client

With the private R3-03 bundle extracted to `../runelite` (or `$env:R3_DIR`), run the named
revision-243 RuneLite client on the same local TSPS world as Blood. Use a disposable TSPS
character, never a real account. You need Python 3.10+ (here via `uv`), JDK 17 for the
gateway build, and desktop JDK 21 selected by `JAVA_HOME` for R3.

```powershell
# Once, from this repository, with TSPS_DIR set as above:
& "$env:TSPS_DIR/runelite-gateway/gradlew.bat" -p "$env:TSPS_DIR/runelite-gateway" installDist
# With the local TSPS server running, enter the world on a fresh test character:
uv run --no-project python -B tools/server/runelite.py --login
```

The launcher starts TSPS's gateway on loopback port 40001, leaving 43594 for Blood
and 43595 for R3 configuration. It verifies the bundle and uses a disposable profile;
closing RuneLite stops the gateway. The client starts muted, including title music.
For `--login` and `--benchmark` only, the local test world requests no terms prompt
and the launcher chooses Continue at the migration notice. Neither mode records
acceptance. Each run generates a new local character; the launcher does not save
or print its password.

Use `--benchmark` instead of `--login` to warm up for 15 seconds in world, report
30 seconds of RuneLite draw intervals, and exit. Omit both flags for manual login.
`--smoke` stops at the title screen without logging in.
The gateway translates packets, so compare gameplay, not raw wire bytes.
See TSPS's `runelite-gateway/COVERAGE.md` for unsupported features.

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
