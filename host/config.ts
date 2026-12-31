// Builds the JSON config handed to `tsps_start`, mirroring
// `config/clientEnv.ts` (build defaults from `REACT_APP_*`, page-host
// substitution for loopback) plus the launch URL params the session replay
// uses (`?username=&password=`). Field names are `game.Config`'s JSON keys.
import {
    getClientConfig,
    getServerListUrl,
    isDebugIdEnabled,
    parseWorldIdFromPath,
} from "./config/clientEnv";

export function buildConfigJson(): string {
    const client = getClientConfig();
    const params = new URLSearchParams(globalThis.location?.search ?? "");
    const worldId =
        parseWorldIdFromPath(globalThis.location?.pathname ?? "", "") ?? params.get("world") ?? "";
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
        username: params.get("username") ?? "",
        password: params.get("password") ?? "",
        debugId: isDebugIdEnabled(),
    });
}
