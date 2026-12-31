// `net_*` imports over WebSocket and the copied `WebRtcGameSocket`.
// Transport 0 is a plain WebSocket at the given URL; transport 1 is WebRTC,
// where the URL is the world id and the signal URL/ICE come from the public
// relay config in `config/clientEnv.ts` (as the original client wires it).
import { getWebRtcRelayConfig } from "./config/clientEnv";
import { WebRtcGameSocket } from "./network/serverConnection/connection/WebRtcGameSocket";
import { copyBytes, empty, text, type HostBridge, type WasmEnv } from "./bridge";

type Socket = WebSocket | WebRtcGameSocket;

function messageBytes(data: unknown): Uint8Array {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return empty();
}

function wire(conn: number, socket: Socket, bridge: HostBridge): void {
    socket.addEventListener("open", () => bridge.netOpen(conn));
    socket.addEventListener("message", (event: Event) => {
        bridge.netMessage(conn, messageBytes((event as MessageEvent).data));
    });
    socket.addEventListener("close", (event: Event) => {
        bridge.netClosed(conn, (event as CloseEvent).code ?? 1000);
    });
    socket.addEventListener("error", () => {});
}

export function netImports(env: WasmEnv, bridge: HostBridge) {
    const sockets = new Map<number, Socket>();
    return {
        net_open: (conn: number, urlPtr: number, urlLen: number, transport: number) => {
            const url = text(env, urlPtr, urlLen);
            let socket: Socket;
            if (transport === 1) {
                socket = new WebRtcGameSocket({ ...getWebRtcRelayConfig(), worldId: url });
            } else {
                const ws = new WebSocket(url);
                ws.binaryType = "arraybuffer";
                socket = ws;
            }
            sockets.set(conn, socket);
            wire(conn, socket, bridge);
        },
        net_send: (conn: number, ptr: number, len: number) => {
            const socket = sockets.get(conn);
            if (!socket) return;
            try {
                socket.send(copyBytes(env, ptr, len));
            } catch (error) {
                console.warn(`[tsps] net send on conn ${conn} failed`, error);
            }
        },
        net_close: (conn: number, code: number) => {
            sockets.get(conn)?.close(code);
            sockets.delete(conn);
        },
    };
}
