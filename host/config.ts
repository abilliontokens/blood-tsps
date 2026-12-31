// Builds the JSON config handed to `tsps_start`, mirroring
// `config/clientEnv.ts` (build defaults from `REACT_APP_*`, page-host
// substitution for loopback) plus the launch URL params the session replay
// uses (`?username=&password=`). Field names are `game.Config`'s JSON keys.
import {
    getBrowserHostWorldConfig,
    getClientConfig,
    getConfiguredServers,
    getServerListUrl,
    isDebugIdEnabled,
    parseWorldIdFromPath,
    type ConfiguredServer,
    type WebRtcRelayConfig,
} from "./config/clientEnv";
import type { CacheInfo } from "./rs/cache/CacheInfo";

/** The `?username=&password=` URL login, local pages only (game/login/urlLogin.ts takeUrlLogin). */
function urlLogin(params: URLSearchParams, hostname: string): { username: string; password: string } {
    const username = params.get("username");
    const password = params.get("password");
    if (!username || !password) return { username: "", password: "" };
    return /^(127\.0\.0\.1|\[::1\]|(.+\.)?localhost)$/.test(hostname) ? { username, password } : { username: "", password: "" };
}

function iceServersJson(servers: RTCIceServer[] | undefined): unknown[] {
    return (servers ?? []).map((server) => ({
        urls: Array.isArray(server.urls) ? server.urls : [server.urls],
        username: server.username,
        credential: server.credential,
    }));
}

function serverJson(server: ConfiguredServer): unknown {
    return {
        name: server.name,
        address: server.address,
        secure: server.secure,
        maxPlayers: server.maxPlayers,
        transport: server.transport === "webrtc" ? "webrtc" : "websocket",
        signalUrl: server.signalUrl,
        worldId: server.worldId,
        iceServers: iceServersJson(server.iceServers),
    };
}

/** The JSON config handed to `tsps_start` (`game.Config`'s keys). `cache` is
 * the info of the cache this page already downloaded (host/cache.ts), which
 * the boot turns into the LoadedCache for init_cache. */
export function buildConfigJson(cache?: CacheInfo): string {
    const client = getClientConfig();
    const location = globalThis.location;
    const params = new URLSearchParams(location?.search ?? "");
    const hostname = location?.hostname ?? "";
    const worldId =
        parseWorldIdFromPath(location?.pathname ?? "", "") ?? params.get("world") ?? "";
    const development = process.env.NODE_ENV === "development";
    const login = urlLogin(params, hostname);
    const browserHost = getBrowserHostWorldConfig();
    const relay: WebRtcRelayConfig | undefined = browserHost;
    return JSON.stringify({
        defaultWsUrl: client.defaultWsUrl,
        serverName: client.defaultServer.name,
        serverAddress: client.defaultServer.address,
        serverSecure: client.defaultServer.secure,
        maxPlayers: client.defaultServer.maxPlayers,
        cacheBaseUrl: client.cacheBaseUrl,
        cacheListUrl: client.cacheListUrl,
        serverListUrl: getServerListUrl(),
        worldId,
        username: login.username,
        password: login.password,
        debugId: isDebugIdEnabled(),
        renderer: params.get("renderer") ?? "",
        cacheName: cache?.name ?? "",
        cacheGame: cache?.game ?? "",
        cacheEnvironment: cache?.environment ?? "",
        cacheRevision: cache?.revision ?? 0,
        cacheTimestamp: cache?.timestamp ?? "",
        cacheSize: cache?.size ?? 0,
        restoreLastServer: client.restoreLastServer,
        configuredDefaultPresent: client.configuredDefaultServer !== undefined,
        pageHostname: hostname,
        development,
        browserHostWorld: browserHost
            ? {
                  worldId: browserHost.worldId,
                  signalUrl: relay?.signalUrl ?? "",
                  iceServers: iceServersJson(relay?.iceServers),
              }
            : null,
        configuredServers: (development ? getConfiguredServers() : undefined)?.map(serverJson) ?? [],
    });
}
