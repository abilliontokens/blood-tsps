// `net_*` imports over WebSocket and the copied `WebRtcGameSocket`.
// Transport 0 is a plain WebSocket at the given URL; transport 1 is WebRTC,
// where the URL is the world id and the signal URL/ICE servers are the ones
// Blood passed with the open (the TS `WebRtcConnectionConfig`); the public
// relay config in `config/clientEnv.ts` is only the fallback when Blood
// passed no signal URL.
import { getPublicWebRtcRelayConfig, getWebRtcRelayConfig, preferWebRtcRelay } from "./config/clientEnv";
import { WebRtcGameSocket } from "./network/serverConnection/connection/WebRtcGameSocket";
import { copyBytes, empty, text, type HostBridge, type WasmEnv } from "./bridge";
import type { CrashCapture } from "./crash-capture";

type Socket = WebSocket | WebRtcGameSocket;

function messageBytes(data: unknown): Uint8Array {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return empty();
}

function wire(conn: number, socket: Socket, bridge: HostBridge, capture?: CrashCapture): void {
    socket.addEventListener("open", () => bridge.netOpen(conn));
    socket.addEventListener("message", (event: Event) => {
        // Capture before the wasm call: the frame that causes a trap must
        // already be in the recording when the trap screen saves it.
        const data = (event as MessageEvent).data;
        if (typeof data === "string") capture?.pushInText(conn, data);
        else capture?.pushIn(conn, messageBytes(data));
        bridge.netMessage(conn, messageBytes(data));
    });
    socket.addEventListener("close", (event: Event) => {
        capture?.pushClose(conn, (event as CloseEvent).code ?? 1000);
        bridge.netClosed(conn, (event as CloseEvent).code ?? 1000);
    });
    socket.addEventListener("error", () => {});
}

export function netImports(env: WasmEnv, bridge: HostBridge, capture?: CrashCapture) {
    const sockets = new Map<number, Socket>();
    return {
        net_open: (conn: number, urlPtr: number, urlLen: number, signalPtr: number, signalLen: number, icePtr: number, iceLen: number, transport: number) => {
            const url = text(env, urlPtr, urlLen);
            let socket: Socket;
            if (transport === 1) {
                const signalUrl = text(env, signalPtr, signalLen);
                let iceServers: RTCIceServer[] = [];
                try {
                    const parsed = JSON.parse(text(env, icePtr, iceLen));
                    if (Array.isArray(parsed)) iceServers = parsed;
                } catch {}
                socket = signalUrl
                    ? new WebRtcGameSocket({ signalUrl, iceServers, worldId: url })
                    : new WebRtcGameSocket({ ...(getWebRtcRelayConfig() ?? getPublicWebRtcRelayConfig()), worldId: url });
            } else {
                const ws = new WebSocket(url);
                ws.binaryType = "arraybuffer";
                socket = ws;
            }
            sockets.set(conn, socket);
            capture?.pushOpen(conn, url, transport);
            wire(conn, socket, bridge, capture);
        },
        net_send: (conn: number, ptr: number, len: number) => {
            const socket = sockets.get(conn);
            if (!socket) return;
            const bytes = copyBytes(env, ptr, len);
            capture?.pushOut(conn, bytes);
            try {
                socket.send(bytes);
            } catch (error) {
                console.warn(`[tsps] net send on conn ${conn} failed`, error);
            }
        },
        net_prefer_relay: () => {
            preferWebRtcRelay();
        },
        net_close: (conn: number, code: number) => {
            sockets.get(conn)?.close(code);
            sockets.delete(conn);
        },
        // World content over the socket's content channel (WebRTC). The
        // JSON answer returns through the same http_done entry as fetch
        // requests; any failure is status 0 with no bytes.
        net_fetch_content: (conn: number, req: number, ptr: number, len: number) => {
            const path = text(env, ptr, len);
            const socket = sockets.get(conn) as WebRtcGameSocket | undefined;
            if (!socket?.fetchContent) {
                bridge.httpDone(req, 0, empty());
                return;
            }
            socket.fetchContent(path).then(
                (data) => bridge.httpDone(req, 200, new TextEncoder().encode(JSON.stringify(data))),
                () => bridge.httpDone(req, 0, empty()),
            );
        },
    };
}
