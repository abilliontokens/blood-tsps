// Golden "packetids": every client/server packet id's wire value and
// payload-length rule from common/packets/*.ts. One record per opcode
// ("client-<value>" / "server-<value>"), fields: value, length. The
// const enums are erased, so the lengths tables (keyed by value) are the
// runtime source; the Blood side iterates its enums by value in the
// same ascending order.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

// Dynamic import by runtime path: the TSPS tree lives outside this project
// (see lib.ts header), so no static specifier can name it.
async function loadLengths(): Promise<{ client: Record<string, number>; server: Record<string, number> }> {
    const client = path.join(tspsDir(), "client");
    const clientMod = (await import(
        pathToFileURL(path.join(client, "common/packets/ClientPacketId.ts")).href
    )) as { CLIENT_PACKET_LENGTHS: Record<string, number> };
    const serverMod = (await import(
        pathToFileURL(path.join(client, "common/packets/ServerPacketId.ts")).href
    )) as { SERVER_PACKET_LENGTHS: Record<string, number> };
    return { client: clientMod.CLIENT_PACKET_LENGTHS, server: serverMod.SERVER_PACKET_LENGTHS };
}

function entries(table: Record<string, number>, prefix: string): GoldenEntry[] {
    return Object.entries(table)
        .map(([value, length]) => ({ value: Number(value), length: Number(length) | 0 }))
        .filter((e) => Number.isInteger(e.value))
        .sort((a, b) => a.value - b.value)
        .map((e) => {
            const writer = new Writer();
            writer.i32("value", e.value);
            writer.i32("length", e.length);
            return { id: `${prefix}-${e.value}`, writer };
        });
}

export default {
    name: "packetids",
    async generate(): Promise<GoldenEntry[]> {
        const { client, server } = await loadLengths();
        return [...entries(client, "client"), ...entries(server, "server")];
    },
} satisfies GoldenDriver;
