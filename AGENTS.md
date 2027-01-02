# Repository Guidelines

This repo (`blood-tsps-client`, at `D:/blood-tsps/client` in this workspace) is one of three nested git repos under the umbrella root `D:/blood-tsps`; the siblings are separate repos — run git in the repo you mean and never commit across them. Paths here are relative to this repo root unless prefixed `../` (sibling repos) or `client/` (from the umbrella root).

| Path | Role | Governing doc |
|---|---|---|
| (this repo) | **Deliverable**: TSPS browser client ported TypeScript → Blood → WebAssembly (1,492 tracked `.blood` files, ~347k lines) | `README.md` |
| `../tsps/` | Upstream reference at pinned commit `3bfa0cde6a`: unchanged game server, cache, shaders, public assets | `../tsps/AGENTS.md`, `../tsps/server/AGENTS.md` — follow inside that subtree |
| `../blood/` | Blood language/toolchain repo (installed separately; see Tooling) | `../blood/AGENTS.md` → `../blood/skills/blood/SKILL.md`, `../blood/docs/style.md`, `../blood/docs/invariants.md` |
| `../java-client/` | **Primary reference for what the client does**: deobfuscated RuneScape client, revision 243 (same rev as the cache). Readable sources in `src/` (CS2 interpreter: `src/com/jagex/oldscape/client/Interpreter.java`), name evidence in `mapping/*.tsv`, r241→r243 diffs in `changes.tsv`. `../tsps/` is the port source, not the truth: it carries stubs and bugs, so every behaviour ported from it is checked against the Java client, and where they differ the Java client decides. Match packets by name, not opcode (Java `resumeStringDialog` = 11, TSPS 194) | `../java-client/README.md` (its `../tools/d2`, `../RELEASE.md` links point at the original bundle and are not in this workspace) |

Nested rules win in their subtree; this file only adds the umbrella map and cross-repo traps. Check `git -C <repo> status` before editing — trees may carry the user's in-flight work.

## Project Overview

This repo reimplements the TSPS WebGL browser client in Blood: game logic, rendering, interfaces, protocol, and sound synthesis are Blood/WASM; a thin TypeScript layer in `host/` covers only what WASM cannot reach (DOM, WebSocket/WebRTC, cache download, Web Audio, Web Workers). The game server is the original TSPS server, unchanged. Ported from upstream `3bfa0cde6a`: 938 of 951 in-scope files (`porting/scope.txt`); the 13 `dropped` files (plugins, WebGPU, map/cache editors, HD/weather, one procedural-texture loader) are deliberate — read the reason on the line before porting one. Playable, not finished; known gaps are listed in `README.md` §Status. No game assets live in this repo — cache/shaders/public files come from `$TSPS_DIR` at build/serve time. BSD 2-Clause (`client/LICENSE`).

## Architecture & Data Flow

Three WASM instances with disjoint heaps and FFI prefixes (`pkg/*/package.blood` allow-lists symbols; a missing prefix fails the link):

- `main_wasm` — main thread: all host services + GL (`gl_* canvas_* net_* cache_* … tsps_*`), boot shell `pkg/main_wasm/main.blood` boxes one `game.App` in a `std.hot` slot and provides the `WebAll` layer around every export.
- `worker_wasm` — jobs only (`cache_* worker_* sq_* canvas2d_* log_* clock_* tsps_*`; **no GL, no net, no DOM**). Job kinds `JOB_SQUARE=2 … JOB_AUDIO_DECODE=17` in `pkg/tsps/game/worker/render_data_worker.blood`.
- `synth_wasm` — AudioWorklet only (`synth_* log_* tsps_*`).

Flow: `host/main.ts` fetches `main.wasm` + `assets.pak`, builds a sparse cache host (HTTP Range over the TSPS cache; a not-yet-fetched group reads as size `-1`, not an error — `cache_ready` signals retry), starts the worker pool, instantiates WASM with the assembled import map, then calls `tsps_start(handle)` with config JSON + pak bytes. A 5 ms host slice accumulates into 20 ms `tsps_tick` calls; `requestAnimationFrame` drives `tsps_frame`; DOM input is translated to **canvas-buffer pixels** (CSS pixels are off by the DPR factor — `bufferPoint` in `host/main.ts`) before crossing. Rendering: `App.frame` → `gl.Gl` service → `pkg/main_wasm/gl_web.blood` externs → `host/gl.ts` (WebGL2). Workers are posted via `host.Jobs` → `host/worker-pool.ts`; reply headers cross as `tsps_job_done`, payloads stay in the host `BlobStore` behind a `blob_id`. Broadcast jobs (init-cache, vars, palette…) are replayed to respawned workers; a trapped worker is terminated and its job rerun once — do not assume a worker survives, and do not treat one trap as fatal. Audio: SFX via `host/audio.ts`; music gets one worklet (`synth.wasm`, bytes passed in `processorOptions`) per synth slot, rendered in 128-sample quanta. Login is deferred: credentials sent before the socket opens sit in `pending_login`, flush on the welcome greeting, and retry once on a fresh direct WebSocket (`pkg/tsps/network/server_connection/login.blood`) — do not "simplify" this into a synchronous connect.

## Key Directories

Paths below are relative to this repo root unless prefixed `../`.

| Path | Purpose |
|---|---|
| `pkg/tsps/` | The client, one namespace per upstream TS area (`common/`, `game/`, `network/`, `render/`, `rs/`, `widgets/`, …) |
| `pkg/tsps/host/` | Blood-side **service declarations** — the capability boundary (`Net`, `Jobs`, `Cache`, `Audio`, …), each with a `.Record` test layer |
| `pkg/tsps/game/app.blood` | Mega-state: every `OsrsClient` field is an `App` field (`this.x` → `app.x`); `App.start`/`App.tick`/`App.frame` |
| `pkg/js/` | JavaScript semantics the port depends on: `num.blood` (`to_int32`, `imul`, `ushr`, `@overflow(wrap)`), gl-matrix, Java random, xxhash |
| `pkg/gl/` | `gl.Gl` service (GL objects are page-mapped ids, `0` = null) + PicoGL port |
| `pkg/{main,worker,synth}_wasm/` | Thin wasm shells: extern services in `web.blood`/`gl_web.blood`, layer composition, `tsps_*` exports |
| `host/` | Browser glue in TS only where WASM can't reach: `main.ts`, `bridge.ts`, `net.ts`, `worker-pool.ts`, `gl.ts`, `cache.ts`, `audio.ts`, `synth-worklet.ts`, `crash-capture.ts` (always-on bounded session ring; auto-download on trap, `window.__tsps.saveRecording()` by hand) |
| `tools/` | Bun/Node scripts (not Blood): `build.ts`, `blood.ts`, `serve.mjs`, `golden/`, `session/`, `shots.ts`, `build-assets.ts` |
| `porting/` | `scope.txt` per-file ledger (format `<ported\|dropped> <upstream-lines> <path> [# reason]`); `staging/` is **retired** (`RETIRED.md`) — `pkg/` is source of truth |
| `golden/`, `dist/`, `.toolchain/` | Generated and git-ignored (`.gitignore`): oracle `.bin`s, build output, local clang/wasm-ld. Never edit; a fresh clone has none of them |
| `../.logs/` (umbrella root `D:/blood-tsps/.logs`) | Working artifacts (probe PNG/JSON/logs). Not docs, not committed — sample only a named probe |

## Development Commands

Run from this repo root (scripts in `package.json`; `check`/`test` go through the pinned-toolchain wrapper `tools/blood.ts`):

```powershell
bun run build   # tools/build.ts -> dist/ (3 wasm shells + assets.pak + page + bundled host JS)
bun run serve   # node tools/serve.mjs -> http://localhost:3100 (fails until dist/ exists)
bun run check   # blood check . --all-errors
bun run test    # blood test .  (needs the TSPS server cache; see Testing & QA)
bun tools/golden/run.ts <name>          # regenerate one golden oracle; bare `bun run golden` exits 2 (name required)
bun tools/shots.ts <expectedUrl> <actualUrl>  # screenshot pixel-diff; needs installed Chrome + both servers up
bun tools/session/session.ts replay --recording golden/session-login.json --kind blood --password <p>  # exit 0 match / 1 mismatch / 2 error
bun tools/session/session.ts self-test  # pure logic, no browser/server needed
```

Upstream server (sibling `../tsps/`, per `README.md`): `git checkout 3bfa0cde6a`, `npm run setup`, `npm exec --yes --package @yarnpkg/cli-dist@4.12.0 -- yarn --cwd server ensure-cache`, then `… yarn --cwd server dev`. The session/shots tools start **no** servers — you run the game server, original page server (`:3000`), and `bun run serve` (`:3100`) yourself, all serving the same cache.

**Skipping Tutorial Island and the first-login screens.** For testing, new accounts should land straight in the world. Two git-ignored local files in the server tree do that; restart the server after changing them:

1. Copy `tools/server/SkipOnboarding.plugin.js` to `../tsps/server/plugins/imported/`.
2. In `../tsps/server/data/definitions/world.local.json`:

```json
{ "plugins": { "TutorialIsland": false }, "pluginConfig": { "SkipOnboarding:enabled": true } }
```

New accounts then spawn in Lumbridge with no tutorial, display-name screen, character creator or Ironman choice (and no tutorial starter kit). This workstation has both set. Never change tracked upstream server source for this.

## Code Conventions & Common Patterns

Blood style is governed by `../blood/docs/style.md` + `../blood/skills/blood/SKILL.md` — follow those, don't restate them. What's load-bearing in `pkg/**`:

- **Namespace = directory path**, first line of every file: `namespace common.packets`. No imports exist; references are fully-qualified dotted names resolved via `package.blood` deps (`js.to_int32`, `host.Net.open`, `std.hot.…`). Crossing into a new package means adding a `Dep` to that `package.blood`.
- **Naming:** types `PascalCase`, functions/fields `snake_case`, constants `SCREAMING_SNAKE`, enum variants `PascalCase` (upstream order preserved; wire values via explicit `.value()`). Methods are free functions `Type.method(mut self: Type, …)` (`pub fn App.tick(…)`).
- **Visibility everywhere:** `pub`/`priv` on items *and* struct fields (`pub struct Pak { priv entries: … }`). Most `App` fields are `pub` by design (mirrors TS `this.x`).
- **Effects are the DI mechanism.** Services declare capabilities (`pub service Net { fn open(…) }` in `pkg/tsps/host/`); functions declare `needs { host.Net, host.Log, gl.Gl }`; implementations are layers — `.Record` for tests, `.Web` for the browser over an `extern service` (`HostSys` in `pkg/main_wasm/web.blood`). Shells compose once (`provide { WebAll } { … }`). **Adding a capability = service + `.Record` layer + extern fn in the right shell + `.Web` layer + JS implementation in `host/*.ts` wired into the import map + FFI prefix allow-listed in that shell's `package.blood`.** Never call the browser directly from `pkg/tsps`.
- **No async, no exceptions.** Completions are queued (`app.net.messages.push(…)`, `app.http.done`, `app.jobs.done`) and drained on tick; TS subscriptions became direct calls. Errors are three-flavoured: typed `fails { Error }` with `fail .Variant` and `?` propagation; `Option` pattern-binding with early return at wasm exports (`let .Some(slot) = std.hot.try_box_take(…) else { return }`); sentinel codes at the host boundary (cache size `-1`, HTTP status `0`, blob size `-1`).
- **Ownership:** explicit `move` on transfer, `.clone()` to retain, `.to_vec()` to copy a borrowed slice at the boundary. Boxed `App`/`Synth` state uses the `try_box_take` + `defer { box_put }` dance — moving the `App` per export cost more than a tick.
- **JS-number traps are silent:** where TS had `number`, bit tricks must use `pkg/js/num.blood` (`js.imul`, `js.ushr`, `js.to_int32`); plain integer overflow diverges. `bool` crosses FFI as `i32`, slices as `(ptr, len)`, timestamps as `f64` ms.
- **Wasm memory growth detaches JS views** (`host/bridge.ts`): re-read `env.memory()` every call; copy bytes out when retaining.
- **Porting recipe:** check `porting/scope.txt` status/reason first → path = drop `client/` prefix, snake_case under `pkg/tsps/<area>/` (long TS files split with `_load`/`_lifecycle`/… suffixes) → header `namespace …` + comment naming the upstream source and any deliberate drops → mirror upstream enum/field shapes → tests in `<name>_tests.blood` beside the module → update the `scope.txt` line.
- **Comments:** `///` doc comments state the contract the signature omits (units, formats, invariants) in a few lines; tool scripts in `tools/` carry a header comment stating usage/env/inputs/outputs — update it in the same commit as behaviour changes. `blood-lint.json` allows `bool_param_flag` + `unused_fails` and exempts three PicoGL types from affine rules — that file is the whole lint config.
- **Cache-busting:** every URL-fetched dist file carries `?v=HOST_ASSET_VERSION` (`host/bridge.ts`, mirrored in `host/index.html`). Bump both when host behaviour changes or stale workers/worklets keep running old code.

## Important Files

| File | Why it matters |
|---|---|
| `README.md` | Status, known gaps, requirements, setup — read first for any client task |
| `workspace.blood` | Members + toolchain pin `0.0.29` (the *only* client pin; `../blood/package.blood` is the compiler's own program) |
| `package.json` | Sole script manifest; no deps, no lockfile |
| `pkg/tsps/package.blood` | `tsps` package: deps `[js, gl]`, `test_caps [.Fs, .Env, .Stdio]` — "Browser access goes through services" |
| `pkg/tsps/game/app.blood` | `App` state bag + `start`/`tick`/`frame` entry points |
| `pkg/main_wasm/main.blood`, `web.blood` | `WebAll` layer composition; `HostSys` extern FFI surface |
| `host/main.ts`, `bridge.ts` | Boot, tick/rAF loops, input scaling; `Handle = bigint`, memory-view rules, `HOST_ASSET_VERSION` |
| `tools/build.ts`, `blood.ts` | Build pipeline stages; single place resolving `BLOOD_BIN`/`BLOOD_CC`/`BLOOD_WASM_LD` |
| `tools/golden/lib.ts` | Golden format spec (`TG01`, sha256 key, f64 ±1 ulp) — `pkg/tsps/golden/writer.blood` mirrors it; keep in step |
| `tools/session/session.ts` | Record/replay spec is its header (~110 lines): tolerances, unvirtualised clocks, exit codes |
| `porting/scope.txt` | 951-line port ledger; parity is proven by golden/session/shots, not by this file |

## Runtime/Tooling Preferences

Developed/tested on Windows 11 x64 + Chrome; Safari/mobile untested. The wiring is Windows-shaped (`.exe` suffixes, `%LOCALAPPDATA%` defaults, LF line endings via `.gitattributes`).

| Tool | Version | Source |
|---|---|---|
| Blood | 0.0.29 | `workspace.blood:4`; binary at `%LOCALAPPDATA%\Programs\Blood\bin\blood.exe` or `$BLOOD_BIN` |
| Clang + `wasm-ld` | 23.1.7 | `.toolchain/bin/` (git-ignored, fresh clone lacks it) or `$BLOOD_CC`/`$BLOOD_WASM_LD` |
| Bun | ≥ 1.3 | build/check/test/bundling — tools use Bun-only APIs (`Bun.build`, `Bun.spawnSync`); never invoke `blood` directly, go through `tools/blood.ts` |
| Node | ≥ 22.16 | `serve.mjs` only (zero-dep `node:http`), the TSPS server, and golden drivers (tsx re-exec under real node) |

**Bun vs Node is structural:** build/check/test/golden/shots run on Bun; `serve` runs on Node; golden deliberately leaves Bun for node+tsx so original TS imports resolve. There is no formatter in this repo (no prettier/biome/eslint config, no lint script in `package.json`) — match surrounding style; the only prettier config in the umbrella is upstream `../tsps/`'s. The three `host/tsconfig*.json` are `noEmit` editor configs; bundling is `Bun.build`, not `tsc`.

Env knobs (all read with a hardcoded `D:/blood-tsps/tsps` fallback — set `TSPS_DIR` if the umbrella moves): `TSPS_DIR` (upstream tree), `TSPS_CACHE` (else `$TSPS_DIR/server/caches/osrs-243_2026-12-09`), `BLOOD_BIN`, `BLOOD_CC`, `BLOOD_WASM_LD`, `PORT`/`HOST` (3100/`0.0.0.0`), `CACHE_DIR`, `SERVER_API_URL` (`http://localhost:8080`), `CHROME_PATH`, `TSPS_USERNAME`/`TSPS_PASSWORD` (session tools only; passwords never stored in recordings). `REACT_APP_*` vars are **compile-time-eliminated** to `undefined` by `tools/build.ts` defines — the served bundle cannot be repointed via env; change `host/config/clientEnv.ts` defaults instead. Build stack sizes are load-bearing: main/worker `--wasm-stack-size 16 MiB`, synth 1 MiB (default 1 MiB surfaces as "memory access out of bounds" at boot).

## Testing & QA

Three layers, all local/manual — **no CI and no coverage gate in this repo** (no `.github/`; don't invent one):

1. **Blood unit tests** — `test "name" { assert … }` blocks in `<unit>_tests.blood` beside the code, namespace `<mod>.tests` (454 files, 1,529 `test` blocks: `find pkg -name '*_tests.blood' | wc -l`, `grep -rE '^test "' --include='*_tests.blood' pkg | wc -l`). No framework/fixtures — language `assert`, `?` early-return, hand-rolled helpers. Run: `bun run test` from this repo root (CWD matters: golden `compare()` reads relative `golden/<name>.bin`). Inner loop: `blood test -k '<name>' path/to/file_tests.blood` (via the wrapper's env). Bare-name filters matching >500 tests need `--all-reaching`. The packet fuzz harness (`pkg/tsps/network/packet/packet_fuzz_tests.blood`, seeded JavaRandom, fixed seeds by default) feeds random/mutated server packets through the decoder and its consumers — widget-text sanitising, CS2 script parse/run, widget hit-testing — requiring a value or `fails`, never a trap or hang; `FUZZ_ITERATIONS`/`FUZZ_SEED` env knobs scale it up.
2. **Golden oracles** — drivers in `tools/golden/<name>.ts` (46 drivers; `lib.ts`/`run.ts`/`config-rest-lib.ts` are infra) regenerate `golden/<name>.bin` from the *original TS client + real cache*; Blood mirrors in `pkg/tsps/golden/*_tests.blood` (48 files incl. infra) rebuild the same records and `compare()` field-for-field (sha256 key, f64 ±1 ulp) — **Writer call order is the schema on both sides**. Adding a golden = new driver file (registry is the directory, no registration) + new mirror test. Goldens are git-ignored and some are hundreds of MB; regenerate before golden tests can pass. Mismatches dump Blood bytes to `golden/out/<id>.bin` — inspect with `--full <id>`.
3. **Browser parity** — `tools/session/` record/replay over CDP (fake WS, virtual clock, seeded RNG; outbound bytes exact except ping `time`, snapshots within documented tolerances) and `tools/shots.ts` screenshot diff (pass ≤0.5% pixels differing by >8/255; needs installed Chrome). `self-test` is the only browser-free check. Player crash recordings are the same format: the page's always-on capture (`host/crash-capture.ts`, ~11 MiB preallocated ring, seeded `Math.random` installed by the capture when the session tool is not driving) auto-downloads on a trap and via `window.__tsps.saveRecording()`; replay them with `bun tools/session/session.ts replay --recording <file> --kind blood --password <p>`. Capture stands down when the session tool's prelude is present, and `?capture=0` disables it.

Prerequisites and traps: most tests need the TSPS **server cache** (`npm run setup` + `ensure-cache` in `../tsps/`); without it, tests fail at cache open, not at assertions. Golden cache location is env-driven in `pkg/tsps/golden/support_tests.blood` (`$TSPS_CACHE` → `$TSPS_DIR/server/caches/osrs-243_2026-12-09` → hardcoded `D:/blood-tsps/tsps/…`). Test-only disk access needs `provide { std.sys.SystemFs, std.sys.SystemEnv }` — production `pkg/tsps` has no Fs capability, which is why golden infra lives in a `*_tests.blood` file. Finish gate for changes in this repo: `bun run check` + `bun run test` (the `../blood/` ratchet/kaizen gate in `../blood/AGENTS.md` applies to the toolchain repo, not to `client/`). Some `pkg/` files predate 0.0.29 syntax (e.g. `84u8` literals) — verify with `blood check` before "modernising" them to skill-guide form.
