// Golden "packets": encoded bytes of every client packet the original
// emits, field order below is the schema shared with
// pkg/tsps/golden/packets_tests.blood (staging 4.packet-b):
//   pb/write-*       PacketBuffer write sequences -> one bytes field
//   pb/read-*        PacketBuffer reads of fixed byte arrays -> scalars
//   pb/xtea          encrypt/decrypt block bytes
//   isaac/*          seeded cipher streams -> i32[]
//   writer/*         PacketWriter flush batches captured off a fake socket
//   node/<NAME>      one PacketBufferNode per OSRS ClientPacketId
//   enc2packet/<NAME> ClientPacketBuffer.toPacket per high-level packet id
//   enc/<case>       ClientBinaryEncoder methods, representative payloads
//   encdispatch/<t>  encodeClientMessage switch cases
// plugin_message is deliberately absent: its JSON payload type belongs to
// the common.network unit, and its framing (opcode + u16 length) is
// covered by the enc2packet/PLUGIN_MESSAGE record.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface PacketBufferLike {
    offset: number;
    data: Uint8Array;
    writeByte(v: number): void;
    writeByteAdd(v: number): void;
    writeByteNeg(v: number): void;
    writeByteSub(v: number): void;
    writeBoolean(v: boolean): void;
    writeShort(v: number): void;
    writeShortLE(v: number): void;
    writeShortAdd(v: number): void;
    writeShortAddLE(v: number): void;
    writeMedium(v: number): void;
    writeMediumLE(v: number): void;
    writeInt(v: number): void;
    writeIntLE(v: number): void;
    writeIntME(v: number): void;
    writeIntIME(v: number): void;
    writeLongMedium(v: bigint): void;
    writeLong(v: bigint): void;
    writeStringCp1252NullTerminated(s: string): void;
    writeStringCp1252NullCircumfixed(s: string): void;
    writeCESU8(s: string): void;
    writeVarInt(v: number): void;
    writeSmartByteShort(v: number): void;
    writeLengthShort(length: number): void;
    writeLengthByte(length: number): void;
    writeLengthInt(length: number): void;
    readUnsignedByte(): number;
    readByte(): number;
    readUnsignedByteAdd(): number;
    readByteAdd(): number;
    readUnsignedByteNeg(): number;
    readByteNeg(): number;
    readUnsignedByteSub(): number;
    readByteSub(): number;
    readUnsignedShort(): number;
    readShort(): number;
    readUnsignedShortLE(): number;
    readShortLE(): number;
    readUnsignedShortAdd(): number;
    readUnsignedShortAddLE(): number;
    readShortAddLE(): number;
    readMedium(): number;
    readInt(): number;
    readUnsignedIntLE(): number;
    readUnsignedIntME(): number;
    readUnsignedIntIME(): number;
    readLong(): bigint;
    readStringCp1252NullTerminated(): string;
    readStringCp1252NullCircumfixed(): string;
    readStringCp1252NullTerminatedOrNull(): string | null;
    readBoolean(): boolean;
    readFloat(): number;
    readUShortSmart(): number;
    readShortSmart(): number;
    readShortSmartSub(): number;
    readIncrSmallSmart(): number;
    readVarInt(): number;
    packBytesToInt(): number;
    readLargeSmart(): number;
    readNullableLargeSmart(): number;
    importIndex(): void;
    readBits(count: number): number;
    bitsRemaining(maxOffset: number): number;
    exportIndex(): void;
    readCESU8(): string;
    xteaEncryptAll(key: number[]): void;
    xteaDecryptAll(key: number[]): void;
    xteaEncrypt(key: number[], start: number, end: number): void;
    xteaDecrypt(key: number[], start: number, end: number): void;
    toArray(): Uint8Array;
}

interface NodeLike {
    packetBuffer: PacketBufferLike;
    toArray(): Uint8Array;
}

interface FakeSocketLike {
    readyState: number;
    binaryType: string;
    send(data: Uint8Array): void;
}

interface WriterLike {
    setSocket(socket: FakeSocketLike): void;
    setIsaacCipher(cipher: IsaacLike): void;
    createPacket(id: number): NodeLike;
    addNode(node: NodeLike): void;
    flush(): void;
    sendImmediate(node: NodeLike): void;
    readonly queueSize: number;
    getBufferSize(): number;
}

interface IsaacLike {
    nextInt(): number;
}

interface ClientPacketBufferLike {
    writeByte(v: number): void;
    toPacket(opcode: number): Uint8Array;
}

interface TileLike {
    x: number;
    y: number;
}

interface EncoderLike {
    encodeHello(client: string, version?: string): Uint8Array;
    encodePing(time: number): Uint8Array;
    encodeHandshake(name?: string, appearance?: { gender?: number; colors?: number[]; kits?: number[]; equip?: number[] }, clientType?: number): Uint8Array;
    encodeLogout(): Uint8Array;
    encodeLogin(username: string, password: string, revision: number, flags?: number): Uint8Array;
    encodeLoginForget(username: string, token: string): Uint8Array;
    encodeCharacterSelect(name: string): Uint8Array;
    encodeCharacterCreate(name: string): Uint8Array;
    encodeCharacterDelete(name: string, confirmName: string): Uint8Array;
    encodeWalk(x: number, y: number, run?: boolean, modifierFlags?: number): Uint8Array;
    encodeMovementInput(input: { seq: number; dx: number; dy: number; rotation: number; duration: number; running: boolean; active: boolean }): Uint8Array;
    encodeSetHeading(heading: number): Uint8Array;
    encodeFace(rot?: number, tile?: TileLike): Uint8Array;
    encodeTeleport(x: number, y: number, level?: number): Uint8Array;
    encodePathfind(id: number, from: { x: number; y: number; plane: number }, to: TileLike, size?: number): Uint8Array;
    encodeLocInteract(id: number, tile: TileLike, level?: number, action?: string, opNum?: number, subOpId?: number): Uint8Array;
    encodeGroundItemAction(payload: { stackId: number; tile: { x: number; y: number; level?: number }; itemId: number; quantity?: number; option?: string; opNum?: number }): Uint8Array;
    encodeInteract(mode: "follow" | "trade", targetId: number): Uint8Array;
    encodeInteractStop(): Uint8Array;
    encodeInventoryUse(slot: number, itemId: number, quantity?: number, option?: string): Uint8Array;
    encodeInventoryUseOn(slot: number, itemId: number, target: { kind: string; id?: number; tile?: TileLike; plane?: number; slot?: number; itemId?: number }): Uint8Array;
    encodeInventoryMove(from: number, to: number): Uint8Array;
    encodeBankDepositInventory(): Uint8Array;
    encodeBankDepositEquipment(): Uint8Array;
    encodeBankMove(from: number, to: number, mode?: "swap" | "insert", tab?: number): Uint8Array;
    encodeWidget(action: "open" | "close", groupId: number, modal?: boolean): Uint8Array;
    encodeWidgetAction(payload: { widgetId: number; groupId: number; childId: number; option?: string; target?: string; opId?: number; buttonNum?: number; cursorX?: number; cursorY?: number; isPrimary?: boolean; slot?: number; itemId?: number }): Uint8Array;
    encodeResumePausebutton(widgetId: number, childIndex: number): Uint8Array;
    encodeResumeCountdialog(value: number): Uint8Array;
    encodeResumeNamedialog(value: string): Uint8Array;
    encodeResumeStringdialog(value: string): Uint8Array;
    encodeIfButtond(payload: { sourceWidgetId: number; sourceSlot: number; sourceItemId: number; targetWidgetId: number; targetSlot: number; targetItemId: number }): Uint8Array;
    encodeEmote(index: number, loop?: boolean): Uint8Array;
    encodeTradeAction(payload: { action: string; slot?: number; quantity?: number; itemId?: number }): Uint8Array;
    encodeChat(text: string, messageType?: "public" | "game" | "friends_chat", autoChat?: boolean, style?: { colorId?: number; effectId?: number; pattern?: number[] }): Uint8Array;
    encodeClanChat(text: string, clanType: number): Uint8Array;
    encodeClanChannelAction(action: "kick" | "ban" | "mute", name: string, value: number): Uint8Array;
    encodeFriendsChatAction(payload: { action: string; name?: string; rank?: number }): Uint8Array;
    encodePrivateMessage(recipient: string, text: string): Uint8Array;
    encodeChatFilter(publicMode: number, privateMode: number, tradeMode: number): Uint8Array;
    encodeReportAbuse(name: string, ruleId: number, mute: boolean): Uint8Array;
    encodeVarpTransmit(varpId: number, value: number): Uint8Array;
    encodeDebug(payload: unknown): Uint8Array;
}

interface Original {
    PacketBuffer: new (arg: number | Uint8Array) => PacketBufferLike;
    PacketWriter: new () => WriterLike;
    IsaacCipher: new (seed?: number[]) => IsaacLike;
    ClientPacketBuffer: new (size?: number) => ClientPacketBufferLike;
    ClientBinaryEncoder: new () => EncoderLike;
    encodeClientMessage(msg: { type: string; payload: unknown }): Uint8Array;
    osrsIds: Record<string, unknown>;
    osrsLengths: Record<number, number>;
    hpIds: Record<string, unknown>;
}

async function loadOriginal(): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string): Promise<unknown> =>
        import(pathToFileURL(path.join(client, rel)).href);
    // Structural casts at the module boundary: the driver only touches the
    // methods named in the interfaces above.
    const pb = (await importFrom("network/packet/PacketBuffer.ts")) as { PacketBuffer: Original["PacketBuffer"] };
    const pw = (await importFrom("network/packet/PacketWriter.ts")) as {
        PacketWriter: Original["PacketWriter"];
        IsaacCipher: Original["IsaacCipher"];
    };
    const enc = (await importFrom("network/packet/ClientBinaryEncoder.ts")) as {
        ClientPacketBuffer: Original["ClientPacketBuffer"];
        ClientBinaryEncoder: Original["ClientBinaryEncoder"];
        encodeClientMessage: Original["encodeClientMessage"];
    };
    const osrs = (await importFrom("common/network/ClientPacketId.ts")) as {
        ClientPacketId: Record<string, unknown>;
        CLIENT_PACKET_LENGTHS: Record<number, number>;
    };
    const hp = (await importFrom("common/packets/ClientPacketId.ts")) as { ClientPacketId: Record<string, unknown> };
    return {
        PacketBuffer: pb.PacketBuffer,
        PacketWriter: pw.PacketWriter,
        IsaacCipher: pw.IsaacCipher,
        ClientPacketBuffer: enc.ClientPacketBuffer,
        ClientBinaryEncoder: enc.ClientBinaryEncoder,
        encodeClientMessage: enc.encodeClientMessage,
        osrsIds: osrs.ClientPacketId,
        osrsLengths: osrs.CLIENT_PACKET_LENGTHS,
        hpIds: hp.ClientPacketId,
    };
}

function bytesRecord(entries: GoldenEntry[], id: string, bytes: Uint8Array): void {
    const w = new Writer();
    w.bytes("bytes", bytes);
    entries.push({ id, writer: w });
}

function fakeSocket(sent: Uint8Array[], readyState = 1): FakeSocketLike {
    return {
        readyState,
        binaryType: "arraybuffer",
        send: (b: Uint8Array) => {
            sent.push(new Uint8Array(b));
        },
    };
}

function enumMembers(enumObj: Record<string, unknown>): Array<[string, number]> {
    const out: Array<[string, number]> = [];
    for (const [k, v] of Object.entries(enumObj)) {
        if (typeof v === "number" && Number.isNaN(Number(k))) out.push([k, v]);
    }
    out.sort((a, b) => a[1] - b[1]);
    return out;
}

function osrsId(o: Original, name: string): number {
    const v = o.osrsIds[name];
    if (typeof v !== "number") throw new Error(`no OSRS packet id ${name}`);
    return v;
}

async function generate(): Promise<GoldenEntry[]> {
    const o = await loadOriginal();
    const entries: GoldenEntry[] = [];
    const enc = new o.ClientBinaryEncoder();

    // ---- pb/write-scalars ----
    {
        const b = new o.PacketBuffer(4096);
        b.writeByte(0); b.writeByte(255); b.writeByte(-1); b.writeByte(300);
        b.writeByteAdd(0); b.writeByteAdd(-128); b.writeByteAdd(127);
        b.writeByteNeg(1); b.writeByteNeg(-1);
        b.writeByteSub(0); b.writeByteSub(128);
        b.writeBoolean(true); b.writeBoolean(false);
        for (const v of [0, -1, 32767, -32768, 4660]) {
            b.writeShort(v); b.writeShortLE(v); b.writeShortAdd(v); b.writeShortAddLE(v);
        }
        b.writeMedium(11259375); b.writeMedium(-1); b.writeMediumLE(11259375); b.writeMediumLE(-1);
        b.writeInt(0); b.writeInt(-1); b.writeInt(305419896); b.writeInt(-2147483648);
        b.writeIntLE(305419896); b.writeIntME(305419896); b.writeIntIME(305419896);
        b.writeLongMedium(0n); b.writeLongMedium(-1n);
        b.writeLongMedium(20015998343851n); b.writeLongMedium(281474976710655n);
        b.writeLong(BigInt("0x123456789abcdef")); b.writeLong(-1n);
        b.writeStringCp1252NullTerminated("Hello");
        b.writeStringCp1252NullTerminated("Café");
        b.writeStringCp1252NullTerminated("");
        b.writeStringCp1252NullCircumfixed("abc");
        b.writeStringCp1252NullCircumfixed("");
        b.writeCESU8("plain");
        b.writeCESU8("é");
        b.writeCESU8("€uro");
        b.writeCESU8("😀");
        b.writeCESU8("a😀é€");
        bytesRecord(entries, "pb/write-scalars", b.toArray());
    }

    // ---- pb/write-varint ----
    {
        const b = new o.PacketBuffer(256);
        for (const v of [0, 1, 127, 128, 300, 16383, 16384, 2097151, 2097152, 268435455, 268435456, -1]) {
            b.writeVarInt(v);
        }
        for (const v of [0, 127, 128, 32767, 16384]) {
            b.writeSmartByteShort(v);
        }
        bytesRecord(entries, "pb/write-varint", b.toArray());
    }

    // ---- pb/write-lengths ----
    {
        const b = new o.PacketBuffer(64);
        b.writeShort(0); b.writeInt(287454020); b.writeLengthShort(4);
        b.writeByte(0); b.writeInt(16909060); b.writeLengthByte(4);
        b.writeInt(0); b.writeShort(43690); b.writeLengthInt(2);
        bytesRecord(entries, "pb/write-lengths", b.toArray());
    }

    // ---- pb/read-scalars ----
    {
        const data = new Uint8Array([
            0, 255, 128, 127, 10, 200, 30, 128, 90, 65, 66, 1, 2, 3, 17, 34, 51, 68, 85, 102,
            119, 136, 153, 170, 187, 204, 221, 238, 255, 0, 63, 128, 0, 1, 2, 3, 4, 5, 6, 7, 8,
            255, 255, 255, 255, 0, 0, 0, 1,
        ]);
        const b = new o.PacketBuffer(data);
        const w = new Writer();
        w.i32("ub", b.readUnsignedByte());
        w.i32("b", b.readByte());
        w.i32("ubAdd", b.readUnsignedByteAdd());
        w.i32("bAdd", b.readByteAdd());
        w.i32("ubNeg", b.readUnsignedByteNeg());
        w.i32("bNeg", b.readByteNeg());
        w.i32("ubSub", b.readUnsignedByteSub());
        w.i32("bSub", b.readByteSub());
        w.i32("ushort", b.readUnsignedShort());
        w.i32("short", b.readShort());
        w.i32("ushortLE", b.readUnsignedShortLE());
        w.i32("shortLE", b.readShortLE());
        w.i32("ushortAdd", b.readUnsignedShortAdd());
        w.i32("ushortAddLE", b.readUnsignedShortAddLE());
        w.i32("shortAddLE", b.readShortAddLE());
        w.i32("medium", b.readMedium());
        w.i32("int", b.readInt());
        w.i32("uintLE", b.readUnsignedIntLE());
        w.i32("uintME", b.readUnsignedIntME());
        w.i32("uintIME", b.readUnsignedIntIME());
        w.i64("long", BigInt.asIntN(64, b.readLong()));
        entries.push({ id: "pb/read-scalars", writer: w });
    }

    // ---- pb/read-strings ----
    {
        const data = new Uint8Array([72, 101, 108, 108, 111, 0, 0, 233, 172, 0, 0, 120, 0, 1, 2]);
        const b = new o.PacketBuffer(data);
        const w = new Writer();
        w.str("str", b.readStringCp1252NullTerminated());
        w.str("circumfixed", b.readStringCp1252NullCircumfixed());
        w.str("orNull1", b.readStringCp1252NullTerminatedOrNull() ?? "<null>");
        w.str("orNull2", b.readStringCp1252NullTerminatedOrNull() ?? "<null>");
        w.u8("bool1", b.readBoolean() ? 1 : 0);
        w.u8("bool2", b.readBoolean() ? 1 : 0);
        entries.push({ id: "pb/read-strings", writer: w });
    }

    // ---- pb/read-smart ----
    {
        const data = new Uint8Array([
            5, 255, 255, 7, 0, 128, 0, 0, 255, 255, 129, 72, 255, 255, 3, 129, 72, 255, 255,
            127, 255, 0, 42, 63, 128, 0, 0,
        ]);
        const b = new o.PacketBuffer(data);
        const w = new Writer();
        w.i32("ushortSmart", b.readUShortSmart());
        w.i32("incrSmallSmart", b.readIncrSmallSmart());
        w.i32("shortSmart1", b.readShortSmart());
        w.i32("shortSmart2", b.readShortSmart());
        w.i32("shortSmartSub1", b.readShortSmartSub());
        w.i32("shortSmartSub2", b.readShortSmartSub());
        w.i32("packBytes1", b.packBytesToInt());
        w.i32("packBytes2", b.packBytesToInt());
        w.i32("varInt", b.readVarInt());
        w.i32("varIntTail", b.readUnsignedByte());
        w.i32("largeSmart", b.readLargeSmart());
        w.i32("nullableLargeSmart", b.readNullableLargeSmart());
        w.i32("largeSmart2", b.readLargeSmart());
        w.f32("float", b.readFloat());
        entries.push({ id: "pb/read-smart", writer: w });
    }

    // ---- pb/read-bits ----
    {
        const b = new o.PacketBuffer(new Uint8Array([177, 193, 60, 255, 0, 170]));
        const w = new Writer();
        b.importIndex();
        w.i32("bits3", b.readBits(3));
        w.i32("bits8", b.readBits(8));
        w.i32("bits1", b.readBits(1));
        w.i32("remaining", b.bitsRemaining(4));
        w.i32("bits13", b.readBits(13));
        b.exportIndex();
        w.i32("tail", b.readUnsignedByte());
        entries.push({ id: "pb/read-bits", writer: w });
    }

    // ---- pb/read-cesu8 ----
    {
        const data = new Uint8Array([
            0, 6, 97, 195, 169, 226, 130, 172,
            0, 3, 195, 40, 65,
            0, 1, 0,
            0, 6, 237, 160, 189, 237, 184, 128,
        ]);
        const b = new o.PacketBuffer(data);
        const w = new Writer();
        w.str("s1", b.readCESU8());
        w.str("s2", b.readCESU8());
        w.str("s3", b.readCESU8());
        w.str("s4", b.readCESU8());
        entries.push({ id: "pb/read-cesu8", writer: w });
    }

    // ---- pb/xtea ----
    {
        const key = [287454020, -559038737, 0, 42];
        const plain = (): PacketBufferLike => {
            const b = new o.PacketBuffer(16);
            b.writeInt(287454020); b.writeInt(-559038737); b.writeInt(7); b.writeInt(-2147483648);
            return b;
        };
        const encBuf = plain();
        encBuf.xteaEncryptAll(key);
        const encBytes = encBuf.toArray();
        const decBuf = new o.PacketBuffer(new Uint8Array(encBytes));
        decBuf.offset = decBuf.data.length;
        decBuf.xteaDecryptAll(key);
        const rangeBuf = plain();
        rangeBuf.writeInt(555); rangeBuf.writeInt(666);
        rangeBuf.xteaEncrypt(key, 4, 20);
        const rangeEnc = rangeBuf.toArray().slice(); // a view would show the decrypt below
        rangeBuf.xteaDecrypt(key, 4, 20);
        const w = new Writer();
        w.bytes("encAll", encBytes);
        w.bytes("decAll", decBuf.toArray());
        w.bytes("rangeEnc", rangeEnc);
        w.bytes("rangeDec", rangeBuf.toArray());
        entries.push({ id: "pb/xtea", writer: w });
    }

    // ---- isaac sequences ----
    {
        const c = new o.IsaacCipher([305419896, -559038737, 42, -1]);
        const values: number[] = [];
        for (let i = 0; i < 300; i++) values.push(c.nextInt());
        const w = new Writer();
        w.i32s("values", values);
        entries.push({ id: "isaac/sequence", writer: w });
        const c2 = new o.IsaacCipher([7, -9]);
        const values2: number[] = [];
        for (let i = 0; i < 40; i++) values2.push(c2.nextInt());
        const w2 = new Writer();
        w2.i32s("values", values2);
        entries.push({ id: "isaac/sequence-short-seed", writer: w2 });
        const c3 = new o.IsaacCipher();
        const values3: number[] = [];
        for (let i = 0; i < 10; i++) values3.push(c3.nextInt());
        const w3 = new Writer();
        w3.i32s("values", values3);
        entries.push({ id: "isaac/sequence-unseeded", writer: w3 });
    }

    // ---- writer/flush-order (packet-flush-order.test.ts) ----
    {
        const sent: Uint8Array[] = [];
        const writer = new o.PacketWriter();
        writer.setSocket(fakeSocket(sent));
        const button = (widgetId: number): void => {
            const packet = writer.createPacket(osrsId(o, "IF_BUTTON1"));
            packet.packetBuffer.writeInt(widgetId);
            packet.packetBuffer.writeShort(-1);
            packet.packetBuffer.writeShort(-1);
            writer.addNode(packet);
        };
        button(1111);
        button(2222);
        writer.flush();
        const w = new Writer();
        w.i32("sends", sent.length);
        w.bytes("sent0", sent[0]!);
        entries.push({ id: "writer/flush-order", writer: w });
    }

    // ---- writer/flush-isaac ----
    {
        const sent: Uint8Array[] = [];
        const writer = new o.PacketWriter();
        writer.setSocket(fakeSocket(sent));
        writer.setIsaacCipher(new o.IsaacCipher([11, 22, 33, 44]));
        const p1 = writer.createPacket(osrsId(o, "IF_BUTTON"));
        p1.packetBuffer.writeInt(777); p1.packetBuffer.writeShort(3); p1.packetBuffer.writeShort(-1);
        writer.addNode(p1);
        const p2 = writer.createPacket(osrsId(o, "OPPLAYER1"));
        p2.packetBuffer.writeShort(99);
        writer.addNode(p2);
        writer.addNode(writer.createPacket(osrsId(o, "IF_CLOSE")));
        writer.flush();
        const w = new Writer();
        w.i32("sends", sent.length);
        w.bytes("sent0", sent[0]!);
        entries.push({ id: "writer/flush-isaac", writer: w });
    }

    // ---- writer/flush-split ----
    {
        const sent: Uint8Array[] = [];
        const writer = new o.PacketWriter();
        writer.setSocket(fakeSocket(sent));
        for (let i = 0; i < 700; i++) {
            const p = writer.createPacket(osrsId(o, "IF_BUTTON1"));
            p.packetBuffer.writeInt(i);
            p.packetBuffer.writeShort(-1);
            p.packetBuffer.writeShort(-1);
            writer.addNode(p);
        }
        writer.flush();
        const w = new Writer();
        w.i32("sends", sent.length);
        w.bytes("send0", sent[0]!);
        w.bytes("send1", sent[1]!);
        entries.push({ id: "writer/flush-split", writer: w });
    }

    // ---- writer/oversized ----
    {
        const sent: Uint8Array[] = [];
        const writer = new o.PacketWriter();
        writer.setSocket(fakeSocket(sent));
        const p = writer.createPacket(osrsId(o, "IF_TRIGGEROPLOCAL"));
        for (let i = 0; i < 5100; i++) p.packetBuffer.writeByte((i * 13 + 5) & 0xff);
        writer.addNode(p);
        writer.flush();
        const w = new Writer();
        w.i32("sends", sent.length);
        w.bytes("sent0", sent[0]!);
        entries.push({ id: "writer/oversized", writer: w });
    }

    // ---- writer/disconnected ----
    {
        const sent: Uint8Array[] = [];
        const writer = new o.PacketWriter();
        writer.setSocket(fakeSocket(sent, 0));
        const p = writer.createPacket(osrsId(o, "IF_BUTTON"));
        p.packetBuffer.writeInt(5);
        writer.addNode(p);
        writer.flush();
        const w = new Writer();
        w.i32("sends", sent.length);
        w.i32("queueSize", writer.queueSize);
        w.i32("bufferSize", writer.getBufferSize());
        entries.push({ id: "writer/disconnected", writer: w });
    }

    // ---- writer/send-immediate (+ isaac) ----
    {
        const sent: Uint8Array[] = [];
        const writer = new o.PacketWriter();
        writer.setSocket(fakeSocket(sent));
        writer.sendImmediate(writer.createPacket(osrsId(o, "IF_CLOSE")));
        const w = new Writer();
        w.i32("sends", sent.length);
        w.bytes("sent0", sent[0]!);
        entries.push({ id: "writer/send-immediate", writer: w });

        const sent2: Uint8Array[] = [];
        const writer2 = new o.PacketWriter();
        writer2.setSocket(fakeSocket(sent2));
        writer2.setIsaacCipher(new o.IsaacCipher([3, 1, 4, 1]));
        const p = writer2.createPacket(osrsId(o, "IF_BUTTON"));
        p.packetBuffer.writeInt(777);
        writer2.sendImmediate(p);
        const w2 = new Writer();
        w2.i32("sends", sent2.length);
        w2.bytes("sent0", sent2[0]!);
        entries.push({ id: "writer/send-immediate-isaac", writer: w2 });
    }

    // ---- node/<OSRS id> ----
    {
        const writer = new o.PacketWriter();
        for (const [name, id] of enumMembers(o.osrsIds)) {
            const len = o.osrsLengths[id] ?? -1;
            const n = len >= 0 ? len : id === osrsId(o, "IF_TRIGGEROPLOCAL") ? 300 : 37;
            const node = writer.createPacket(id);
            for (let i = 0; i < n; i++) node.packetBuffer.writeByte((i * 37 + 11) & 0xff);
            bytesRecord(entries, `node/${name}`, node.toArray());
        }
    }

    // ---- enc2packet/<high-level id> ----
    {
        for (const [name, id] of enumMembers(o.hpIds)) {
            const buf = new o.ClientPacketBuffer(64);
            buf.writeByte(0xaa); buf.writeByte(0xbb); buf.writeByte(0xcc);
            bytesRecord(entries, `enc2packet/${name}`, buf.toPacket(id));
        }
    }

    // ---- enc/<direct encoder cases> ----
    const encCase = (id: string, bytes: Uint8Array): void => bytesRecord(entries, `enc/${id}`, bytes);
    encCase("hello-default", enc.encodeHello("tsps-client"));
    encCase("hello-version", enc.encodeHello("tsps-client", "1.2.3"));
    encCase("ping", enc.encodePing(-123456));
    encCase("handshake-bare", enc.encodeHandshake());
    encCase("handshake-name-only", enc.encodeHandshake("Bob"));
    encCase("handshake-appearance", enc.encodeHandshake("Zezima", { gender: 1, colors: [7, 18, 9, 5, 0], kits: [0, 1, 2, 3, 4, 5, 6], equip: [4151, 0, 1201] }, 3));
    encCase("logout", enc.encodeLogout());
    encCase("login", enc.encodeLogin("bob", "pw", 243));
    encCase("login-flags", enc.encodeLogin("bob", "pw", 243, 7));
    encCase("login-forget", enc.encodeLoginForget("bob", "token-123"));
    encCase("character-select", enc.encodeCharacterSelect("Alice"));
    encCase("character-create", enc.encodeCharacterCreate("Alice"));
    encCase("character-delete", enc.encodeCharacterDelete("Alice", "alice"));
    encCase("walk-plain", enc.encodeWalk(3200, 3201, false));
    encCase("walk-run-modifiers", enc.encodeWalk(3200, 3201, true, 85));
    encCase("walk-negative", enc.encodeWalk(-100, 70000, true));
    encCase("movement-input", enc.encodeMovementInput({ seq: -5, dx: -3, dy: 4, rotation: 1024, duration: 200, running: true, active: false }));
    encCase("set-heading", enc.encodeSetHeading(255));
    encCase("face-none", enc.encodeFace());
    encCase("face-rot", enc.encodeFace(1024));
    encCase("face-tile", enc.encodeFace(undefined, { x: 3200, y: 3201 }));
    encCase("face-both", enc.encodeFace(2048, { x: 3200, y: 3201 }));
    encCase("teleport-default", enc.encodeTeleport(3200, 3201));
    encCase("teleport-level", enc.encodeTeleport(3200, 3201, 2));
    encCase("pathfind", enc.encodePathfind(987654, { x: 3200, y: 3201, plane: 2 }, { x: 3300, y: 3400 }));
    encCase("pathfind-size", enc.encodePathfind(987654, { x: 3200, y: 3201, plane: 2 }, { x: 3300, y: 3400 }, 3));
    encCase("loc-interact-full", enc.encodeLocInteract(1234, { x: 3200, y: 3201 }, 2, "Open", 3, 4));
    encCase("loc-interact-defaults", enc.encodeLocInteract(99, { x: 1, y: 2 }));
    encCase("ground-item", enc.encodeGroundItemAction({ stackId: -559038737, tile: { x: 3200, y: 3201, level: 1 }, itemId: 4151, quantity: 250, option: "Take", opNum: 2 }));
    encCase("ground-item-defaults", enc.encodeGroundItemAction({ stackId: 7, tile: { x: 3, y: 4 }, itemId: 99 }));
    encCase("interact-follow", enc.encodeInteract("follow", 77));
    encCase("interact-trade", enc.encodeInteract("trade", 77));
    encCase("interact-stop", enc.encodeInteractStop());
    encCase("inventory-use", enc.encodeInventoryUse(3, 4151, 250, "Eat"));
    encCase("inventory-use-defaults", enc.encodeInventoryUse(3, 4151));
    encCase("inventory-use-on-npc", enc.encodeInventoryUseOn(2, 4151, { kind: "npc", id: 1234 }));
    encCase("inventory-use-on-loc", enc.encodeInventoryUseOn(2, 4151, { kind: "loc", id: 55, tile: { x: 3200, y: 3201 }, plane: 1 }));
    encCase("inventory-use-on-obj", enc.encodeInventoryUseOn(2, 4151, { kind: "obj", id: 995, tile: { x: 10, y: 11 } }));
    encCase("inventory-use-on-player", enc.encodeInventoryUseOn(2, 4151, { kind: "player", id: 9 }));
    encCase("inventory-use-on-inv", enc.encodeInventoryUseOn(2, 4151, { kind: "inv", slot: 4, itemId: 4151 }));
    encCase("inventory-move", enc.encodeInventoryMove(5, 9));
    encCase("bank-deposit-inventory", enc.encodeBankDepositInventory());
    encCase("bank-deposit-equipment", enc.encodeBankDepositEquipment());
    encCase("bank-move-swap", enc.encodeBankMove(1, 2));
    encCase("bank-move-insert-tab", enc.encodeBankMove(1, 2, "insert", 3));
    encCase("widget-open", enc.encodeWidget("open", 55));
    encCase("widget-close-modal", enc.encodeWidget("close", 55, true));
    encCase("widget-action-full", enc.encodeWidgetAction({ widgetId: 287454020, groupId: 10, childId: 20, option: "Cast", target: "Fire rune", opId: 7, buttonNum: 2, cursorX: 640, cursorY: 480, isPrimary: true, slot: 3, itemId: 4151 }));
    encCase("widget-action-defaults", enc.encodeWidgetAction({ widgetId: 5, groupId: 6, childId: 7 }));
    encCase("resume-pausebutton", enc.encodeResumePausebutton(287454020, 42));
    encCase("resume-countdialog", enc.encodeResumeCountdialog(-99));
    encCase("resume-namedialog", enc.encodeResumeNamedialog("Alice"));
    encCase("resume-stringdialog", enc.encodeResumeStringdialog("hello world"));
    encCase("if-buttond", enc.encodeIfButtond({ sourceWidgetId: 111, sourceSlot: 2, sourceItemId: 4151, targetWidgetId: 222, targetSlot: 3, targetItemId: 995 }));
    encCase("emote-loop", enc.encodeEmote(168, true));
    encCase("emote-once", enc.encodeEmote(0));
    encCase("trade-offer", enc.encodeTradeAction({ action: "offer", slot: 1, quantity: 250, itemId: 4151 }));
    encCase("trade-remove", enc.encodeTradeAction({ action: "remove", slot: 2, quantity: 1, itemId: 995 }));
    encCase("trade-accept", enc.encodeTradeAction({ action: "accept" }));
    encCase("trade-decline", enc.encodeTradeAction({ action: "decline" }));
    encCase("trade-confirm-accept", enc.encodeTradeAction({ action: "confirm_accept" }));
    encCase("trade-confirm-decline", enc.encodeTradeAction({ action: "confirm_decline" }));
    encCase("chat-public", enc.encodeChat("hello"));
    encCase("chat-game", enc.encodeChat("hello", "game"));
    encCase("chat-friends-style-ignored", enc.encodeChat("hello", "friends_chat", false, { colorId: 5, effectId: 6, pattern: [13] }));
    encCase("chat-autochat", enc.encodeChat("autochat phrase", undefined, true));
    encCase("chat-styled", enc.encodeChat("styled", undefined, false, { colorId: 5, effectId: 6, pattern: [13, 14, 15] }));
    encCase("chat-styled-effect-only", enc.encodeChat("wave", undefined, false, { effectId: 9 }));
    encCase("chat-unicode", enc.encodeChat("héllo € 😀"));
    encCase("clan-chat", enc.encodeClanChat("clan text", 2));
    encCase("clan-channel-kick", enc.encodeClanChannelAction("kick", "Bob", 1));
    encCase("clan-channel-ban", enc.encodeClanChannelAction("ban", "Bob", 2));
    encCase("clan-channel-mute", enc.encodeClanChannelAction("mute", "Bob", 1));
    encCase("friends-join", enc.encodeFriendsChatAction({ action: "join", name: "Alice" }));
    encCase("friends-leave", enc.encodeFriendsChatAction({ action: "leave" }));
    encCase("friends-kick", enc.encodeFriendsChatAction({ action: "kick", name: "Bob" }));
    encCase("friends-add", enc.encodeFriendsChatAction({ action: "add_friend", name: "Bob" }));
    encCase("friends-remove", enc.encodeFriendsChatAction({ action: "remove_friend", name: "Bob" }));
    encCase("friends-rank", enc.encodeFriendsChatAction({ action: "set_friend_rank", name: "Bob", rank: 6 }));
    encCase("friends-add-ignore", enc.encodeFriendsChatAction({ action: "add_ignore", name: "Bob" }));
    encCase("friends-remove-ignore", enc.encodeFriendsChatAction({ action: "remove_ignore", name: "Bob" }));
    encCase("private-message", enc.encodePrivateMessage("Alice", "hey there"));
    encCase("chat-filter", enc.encodeChatFilter(0, 2, 1));
    encCase("report-abuse", enc.encodeReportAbuse("Bad Guy", 171, true));
    encCase("report-abuse-masked", enc.encodeReportAbuse("Bad Guy", 300, false));
    encCase("varp-transmit", enc.encodeVarpTransmit(1234, -506097));
    encCase("debug", enc.encodeDebug({ kind: "anim_request", requestId: 9 }));

    // ---- encdispatch/<switch cases> ----
    // The second chat case rides the "chat" type with a friends_chat payload.
    const disp = (id: string, payload: unknown): void =>
        bytesRecord(entries, `encdispatch/${id}`, o.encodeClientMessage({ type: id === "chat-friends" ? "chat" : id, payload }));
    disp("hello", { client: "tsps-client", version: "9.9" });
    disp("ping", { time: 42 });
    disp("handshake", { name: "Bob", clientType: 1 });
    disp("logout", {});
    disp("login", { username: "bob", password: "pw", revision: 243, flags: 5 });
    disp("login_forget", { username: "bob", token: "tok" });
    disp("character_select", { name: "Alice" });
    disp("character_create", { name: "Alice" });
    disp("character_delete", { name: "Alice", confirmName: "alice" });
    disp("walk", { to: { x: 3200, y: 3201 }, run: true, modifierFlags: 85 });
    disp("movement_input", { seq: 7, dx: 1, dy: -1, rotation: 512, duration: 60, running: false, active: true });
    disp("face", { rot: 2048 });
    disp("set_heading", { heading: 9 });
    disp("teleport", { to: { x: 3200, y: 3201 } });
    disp("pathfind", { id: 55, from: { x: 3200, y: 3201, plane: 0 }, to: { x: 3300, y: 3400 }, size: 2 });
    disp("loc_interact", { id: 1234, tile: { x: 3200, y: 3201 }, level: 1, action: "Open", opNum: 2, subOpId: 1 });
    disp("ground_item_action", { stackId: 77, tile: { x: 3200, y: 3201, level: 0 }, itemId: 995, quantity: 3, option: "Take", opNum: 1 });
    disp("interact", { mode: "trade", targetId: 77, modifierFlags: 33 });
    disp("interact_stop", {});
    disp("inventory_use", { slot: 1, itemId: 385, quantity: 1, option: "Eat" });
    disp("inventory_use_on", { slot: 1, itemId: 385, target: { kind: "npc", id: 31 } });
    disp("inventory_move", { from: 1, to: 2 });
    disp("bank_deposit_inventory", {});
    disp("bank_deposit_equipment", {});
    disp("bank_move", { from: 4, to: 9, mode: "insert", tab: 1 });
    disp("widget", { action: "close", groupId: 55, modal: true });
    disp("widget_action", { widgetId: 111, groupId: 2, childId: 3, option: "Cast", target: "", opId: 1, buttonNum: 1, cursorX: 10, cursorY: 20, isPrimary: false, slot: 0, itemId: 555 });
    disp("resume_pausebutton", { widgetId: 222, childIndex: 5 });
    disp("if_buttond", { sourceWidgetId: 111, sourceSlot: 2, sourceItemId: 4151, targetWidgetId: 222, targetSlot: 3, targetItemId: 995 });
    disp("emote", { index: 7, loop: true });
    disp("trade_action", { action: "decline" });
    disp("chat", { text: "hey", chatType: 1, colorId: 3 });
    disp("chat-friends", { text: "fc", messageType: "friends_chat", colorId: 9 });
    disp("clan_chat", { text: "clan", clanType: 1 });
    disp("clan_channel_action", { action: "ban", name: "Eve", value: 2 });
    disp("friends_chat_action", { action: "set_friend_rank", name: "Mod", rank: 7 });
    disp("private_message", { recipient: "Alice", text: "hi" });
    disp("chat_filter", { publicMode: 1, privateMode: 0, tradeMode: 2 });
    disp("report_abuse", { name: "Rude", ruleId: 300, mute: false });
    disp("varp_transmit", { varpId: 42, value: -1 });
    disp("resume_countdialog", { amount: 123 });
    disp("resume_namedialog", { value: "Alice" });
    disp("resume_stringdialog", { value: "typed" });
    disp("debug", { kind: "projectiles_snapshot", requestId: 3, snapshot: { a: [1, 2] } });

    return entries;
}

const driver: GoldenDriver = { name: "packets", generate };
export default driver;
