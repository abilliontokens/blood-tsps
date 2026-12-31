// Golden "sync_bitstream": BitStream reads over fixed buffers, recorded
// from the original TS reader. The Blood side runs the identical call
// sequences in sync_bitstream_tests.blood.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface BitStreamCtor {
    new (buffer: Uint8Array): {
        readonly length: number;
        readonly remaining: number;
        readonly bitPosition: number;
        readonly bytePosition: number;
        initBitAccess(): void;
        finishBitAccess(): void;
        readBits(count: number): number;
        readByte(): number;
        readUnsignedByte(): number;
        readUnsignedByteA(): number;
        readUnsignedByteC(): number;
        readUnsignedByteS(): number;
        readUnsignedShortLE(): number;
        readUnsignedShortBE(): number;
        readShortLE(): number;
        readShortBE(): number;
        readUnsignedShortLEA(): number;
        readUnsignedShortBEA(): number;
        readByteNeg(): number;
        readByteSub(): number;
        readIntBE(): number;
        readUnsignedIntIME(): number;
        readUnsignedIntME(): number;
        readUShortSmart(): number;
        readString(): string;
        readStringCp1252NullTerminated(): string;
        readBytes(length: number): Uint8Array;
        skip(length: number): void;
    };
}

const BITS_BYTES = new Uint8Array([
    0xab, 0xcd, 0xef, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde,
]);

const BYTE_BYTES = new Uint8Array([
    0xab, 0xcd, 0xef, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x0f,
    0x80, 0x7f, 0xff, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09,
    0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x22, 0x33, 0x44, 0x55,
]);

async function loadBitStream(): Promise<BitStreamCtor> {
    const url = pathToFileURL(
        path.join(tspsDir(), "client", "game", "sync", "BitStream.ts"),
    ).href;
    const mod = (await import(url)) as { BitStream: BitStreamCtor };
    return mod.BitStream;
}

const driver: GoldenDriver = {
    name: "sync_bitstream",
    async generate(): Promise<GoldenEntry[]> {
        const BitStream = await loadBitStream();
        const entries: GoldenEntry[] = [];

        {
            const s = new BitStream(BITS_BYTES);
            const w = new Writer();
            w.i32("length", s.length);
            s.initBitAccess();
            w.i32("bits1", s.readBits(1));
            w.i32("bits3", s.readBits(3));
            w.i32("bits8", s.readBits(8));
            w.i32("bits16", s.readBits(16));
            w.i32("bits5", s.readBits(5));
            w.i32("bits17", s.readBits(17));
            w.i32("bits12", s.readBits(12));
            w.i32("bit_position", s.bitPosition);
            s.finishBitAccess();
            w.i32("byte_position", s.bytePosition);
            w.i32("remaining", s.remaining);
            entries.push({ id: "bits", writer: w });
        }

        {
            const s = new BitStream(BYTE_BYTES);
            const w = new Writer();
            w.i32("ubyte", s.readUnsignedByte());
            w.i32("byte", s.readByte());
            w.i32("ubyte_a", s.readUnsignedByteA());
            w.i32("ubyte_c", s.readUnsignedByteC());
            w.i32("ubyte_s", s.readUnsignedByteS());
            w.i32("ushort_le", s.readUnsignedShortLE());
            w.i32("ushort_be", s.readUnsignedShortBE());
            w.i32("short_be", s.readShortBE());
            w.i32("short_le", s.readShortLE());
            w.i32("ushort_lea", s.readUnsignedShortLEA());
            w.i32("ushort_bea", s.readUnsignedShortBEA());
            w.i32("byte_neg", s.readByteNeg());
            w.i32("byte_sub", s.readByteSub());
            w.i32("int_be", s.readIntBE());
            w.i32("uint_ime", s.readUnsignedIntIME());
            w.i32("uint_me", s.readUnsignedIntME());
            w.i32("byte_position", s.bytePosition);
            entries.push({ id: "bytes", writer: w });
        }

        {
            const w = new Writer();
            const single = new BitStream(new Uint8Array([100]));
            w.i32("smart_single", single.readUShortSmart());
            const dbl = new BitStream(new Uint8Array([0xc8, 0x32]));
            w.i32("smart_double", dbl.readUShortSmart());
            const exact = new BitStream(new Uint8Array([127, 128, 0]));
            w.i32("smart_127", exact.readUShortSmart());
            w.i32("smart_32768", exact.readUShortSmart());
            entries.push({ id: "smart", writer: w });
        }

        {
            const s = new BitStream(new Uint8Array([72, 101, 108, 108, 111, 10, 0x80, 0x99, 0x41, 0, 9, 9]));
            const w = new Writer();
            w.str("text10", s.readString());
            w.str("text0", s.readStringCp1252NullTerminated());
            w.i32("remaining", s.remaining);
            s.skip(1);
            w.i32("byte_position", s.bytePosition);
            entries.push({ id: "strings", writer: w });
        }

        {
            const s = new BitStream(new Uint8Array([1, 2, 3, 4, 5, 6]));
            const w = new Writer();
            w.bytes("slice", s.readBytes(3));
            w.i32("byte_position", s.bytePosition);
            s.skip(10);
            w.i32("byte_position_clamped", s.bytePosition);
            w.i32("length", s.length);
            entries.push({ id: "slice", writer: w });
        }

        return entries;
    },
};

export default driver;
