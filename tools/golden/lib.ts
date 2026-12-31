// Golden records: the canonical format shared with the Blood side
// (pkg/tsps/golden/writer.blood mirrors this file; keep the two in step).
//
// File golden/<name>.bin:
//   "TG01"                        magic, 4 bytes
//   u32le recordCount
//   per record:
//     u32le idLen, id (UTF-8), u32le payloadLen, payload
//
// Payload: the generator's Writer calls in a fixed order, no field tags.
// The schema is that call order; both sides must emit fields identically.
//   u8      1 byte
//   i32     4 bytes, little-endian two's complement
//   i64     8 bytes, little-endian two's complement
//   f32     4 bytes, little-endian IEEE-754 bits
//   f64     8 bytes, little-endian IEEE-754 bits
//   str     u32le byte length + UTF-8 bytes
//   bytes   u32le length + raw bytes
//   i32[]   u32le count + i32 elements
//   f32[]   u32le count + f32 elements
//   f64[]   u32le count + f64 elements
//
// The comparison key is sha256(payload). Everything must match exactly
// except f64 fields, which may differ by 1 ulp (see diffFull).
//
// Adding a golden:
//   TS side:    write tools/golden/<name>.ts whose default export is a GoldenDriver whose
//               generate() returns { id, writer } per record (writer calls in
//               fixed order, labels are for --full diffs); no registration,
//               run.ts finds it by filename: `bun tools/golden/run.ts <name>`.
//   Blood side: in a *_tests.blood file, build golden.Actual records with the
//               same writer calls and assert
//               golden.tests.compare("<name>", actual).mismatches == []
//               (see golden/archives_tests.blood). On mismatch the Blood side
//               writes its payload bytes to golden/out/<id>.bin; inspect with
//               `bun tools/golden/run.ts <name> --full <id>`.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type FieldKind =
    | "u8"
    | "i32"
    | "i64"
    | "f32"
    | "f64"
    | "str"
    | "bytes"
    | "i32[]"
    | "f32[]"
    | "f64[]";

export interface Field {
    label: string;
    kind: FieldKind;
    value: unknown;
}

const KIND_ELEM: Record<FieldKind, number> = {
    u8: 1,
    i32: 4,
    i64: 8,
    f32: 4,
    f64: 8,
    str: 1,
    bytes: 1,
    "i32[]": 4,
    "f32[]": 4,
    "f64[]": 8,
};

export class Writer {
    readonly fields: Field[] = [];
    private parts: Buffer[] = [];

    private pushBytes(b: Buffer): void {
        this.parts.push(b);
    }

    private pushU32(v: number): void {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(v >>> 0, 0);
        this.pushBytes(b);
    }

    u8(label: string, v: number): this {
        this.fields.push({ label, kind: "u8", value: v & 0xff });
        this.pushBytes(Buffer.from([v & 0xff]));
        return this;
    }

    i32(label: string, v: number): this {
        this.fields.push({ label, kind: "i32", value: v | 0 });
        const b = Buffer.alloc(4);
        b.writeInt32LE(v | 0, 0);
        this.pushBytes(b);
        return this;
    }

    i64(label: string, v: bigint | number): this {
        const big = typeof v === "bigint" ? v : BigInt(v | 0);
        this.fields.push({ label, kind: "i64", value: big });
        const b = Buffer.alloc(8);
        b.writeBigInt64LE(big, 0);
        this.pushBytes(b);
        return this;
    }

    f32(label: string, v: number): this {
        this.fields.push({ label, kind: "f32", value: v });
        const b = Buffer.alloc(4);
        b.writeFloatLE(v, 0);
        this.pushBytes(b);
        return this;
    }

    f64(label: string, v: number): this {
        this.fields.push({ label, kind: "f64", value: v });
        const b = Buffer.alloc(8);
        b.writeDoubleLE(v, 0);
        this.pushBytes(b);
        return this;
    }

    str(label: string, v: string): this {
        this.fields.push({ label, kind: "str", value: v });
        const b = Buffer.from(v, "utf8");
        this.pushU32(b.length);
        this.pushBytes(b);
        return this;
    }

    bytes(label: string, v: Uint8Array): this {
        this.fields.push({ label, kind: "bytes", value: v });
        this.pushU32(v.length);
        this.pushBytes(Buffer.from(v));
        return this;
    }

    i32s(label: string, v: ArrayLike<number>): this {
        const arr = Array.from({ length: v.length }, (_, i) => v[i] | 0);
        this.fields.push({ label, kind: "i32[]", value: arr });
        this.pushU32(arr.length);
        for (const x of arr) {
            const b = Buffer.alloc(4);
            b.writeInt32LE(x, 0);
            this.pushBytes(b);
        }
        return this;
    }

    f32s(label: string, v: ArrayLike<number>): this {
        const arr = Array.from({ length: v.length }, (_, i) => v[i]!);
        this.fields.push({ label, kind: "f32[]", value: arr });
        this.pushU32(arr.length);
        for (const x of arr) {
            const b = Buffer.alloc(4);
            b.writeFloatLE(x, 0);
            this.pushBytes(b);
        }
        return this;
    }

    f64s(label: string, v: ArrayLike<number>): this {
        const arr = Array.from({ length: v.length }, (_, i) => v[i]!);
        this.fields.push({ label, kind: "f64[]", value: arr });
        this.pushU32(arr.length);
        for (const x of arr) {
            const b = Buffer.alloc(8);
            b.writeDoubleLE(x, 0);
            this.pushBytes(b);
        }
        return this;
    }

    payload(): Buffer {
        return Buffer.concat(this.parts);
    }

    hash(): string {
        return createHash("sha256").update(this.payload()).digest("hex");
    }
}

export interface GoldenEntry {
    id: string;
    writer: Writer;
}

export interface GoldenRecord {
    id: string;
    payload: Buffer;
}

export function tspsDir(): string {
    return process.env.TSPS_DIR ?? "D:/blood-tsps/tsps";
}

/** The server cache the goldens and native tests read. */
export function cacheDir(): string {
    return process.env.TSPS_CACHE ?? path.join(tspsDir(), "server/caches/osrs-243_2026-12-09");
}

export function repoRoot(): string {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

export function goldenDir(): string {
    return path.join(repoRoot(), "golden");
}

export function goldenFile(name: string): string {
    return path.join(goldenDir(), `${name}.bin`);
}

/** Blood writes golden/out/<this>.bin for the first mismatch; TS --full reads it. */
export function outFileName(id: string): string {
    return id.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function serializeRecords(records: GoldenRecord[]): Buffer {
    const parts: Buffer[] = [Buffer.from("TG01", "ascii")];
    const count = Buffer.alloc(4);
    count.writeUInt32LE(records.length, 0);
    parts.push(count);
    for (const r of records) {
        const id = Buffer.from(r.id, "utf8");
        const len = Buffer.alloc(4);
        len.writeUInt32LE(id.length, 0);
        parts.push(len, id);
        const plen = Buffer.alloc(4);
        plen.writeUInt32LE(r.payload.length, 0);
        parts.push(plen, r.payload);
    }
    return Buffer.concat(parts);
}

export function parseRecords(data: Buffer): GoldenRecord[] {
    if (data.length < 8 || data.subarray(0, 4).toString("ascii") !== "TG01") {
        throw new Error("bad golden magic");
    }
    let off = 4;
    const count = data.readUInt32LE(off);
    off += 4;
    const records: GoldenRecord[] = [];
    for (let i = 0; i < count; i++) {
        if (off + 4 > data.length) throw new Error(`truncated record ${i} id length`);
        const idLen = data.readUInt32LE(off);
        off += 4;
        if (off + idLen + 4 > data.length) throw new Error(`truncated record ${i} id`);
        const id = data.subarray(off, off + idLen).toString("utf8");
        off += idLen;
        const plen = data.readUInt32LE(off);
        off += 4;
        if (off + plen > data.length) throw new Error(`truncated record ${i} payload`);
        records.push({ id, payload: Buffer.from(data.subarray(off, off + plen)) });
        off += plen;
    }
    if (off !== data.length) throw new Error("trailing bytes in golden file");
    return records;
}

export async function writeGolden(name: string, entries: GoldenEntry[]): Promise<string> {
    const file = goldenFile(name);
    await mkdir(path.dirname(file), { recursive: true });
    const records = entries.map((e) => ({ id: e.id, payload: e.writer.payload() }));
    await writeFile(file, serializeRecords(records));
    return file;
}

export async function readGolden(name: string): Promise<GoldenRecord[]> {
    return parseRecords(await readFile(goldenFile(name)));
}

/** Decodes one payload against a field schema (label + kind, in order). */
export function decodeFields(payload: Buffer, schema: { label: string; kind: FieldKind }[]): Field[] {
    let off = 0;
    const need = (n: number, what: string): void => {
        if (off + n > payload.length) throw new Error(`payload truncated at ${what} (offset ${off}, need ${n})`);
    };
    const out: Field[] = [];
    for (const f of schema) {
        switch (f.kind) {
            case "u8": {
                need(1, f.label);
                out.push({ ...f, value: payload[off]! });
                off += 1;
                break;
            }
            case "i32": {
                need(4, f.label);
                out.push({ ...f, value: payload.readInt32LE(off) });
                off += 4;
                break;
            }
            case "i64": {
                need(8, f.label);
                out.push({ ...f, value: payload.readBigInt64LE(off) });
                off += 8;
                break;
            }
            case "f32": {
                need(4, f.label);
                out.push({ ...f, value: payload.readFloatLE(off) });
                off += 4;
                break;
            }
            case "f64": {
                need(8, f.label);
                out.push({ ...f, value: payload.readDoubleLE(off) });
                off += 8;
                break;
            }
            case "str":
            case "bytes": {
                need(4, f.label);
                const len = payload.readUInt32LE(off);
                off += 4;
                need(len, f.label);
                const raw = payload.subarray(off, off + len);
                out.push({ ...f, value: f.kind === "str" ? raw.toString("utf8") : Buffer.from(raw) });
                off += len;
                break;
            }
            case "i32[]":
            case "f32[]":
            case "f64[]": {
                need(4, f.label);
                const count = payload.readUInt32LE(off);
                off += 4;
                const elem = KIND_ELEM[f.kind];
                need(count * elem, f.label);
                const arr: number[] = [];
                for (let i = 0; i < count; i++) {
                    if (f.kind === "i32[]") arr.push(payload.readInt32LE(off));
                    else if (f.kind === "f32[]") arr.push(payload.readFloatLE(off));
                    else arr.push(payload.readDoubleLE(off));
                    off += elem;
                }
                out.push({ ...f, value: arr });
                break;
            }
        }
    }
    if (off !== payload.length) throw new Error(`payload has ${payload.length - off} trailing bytes`);
    return out;
}

export function formatValue(kind: FieldKind, value: unknown): string {
    switch (kind) {
        case "f32":
            return `${(value as number).toPrecision(9)} (bits 0x${floatBits32(value as number).toString(16)})`;
        case "f64":
            return `${(value as number).toPrecision(17)} (bits 0x${floatBits64(value as number).toString(16)})`;
        case "bytes": {
            const b = value as Uint8Array;
            const hex = Buffer.from(b.subarray(0, 32)).toString("hex");
            return `${b.length} bytes ${hex}${b.length > 32 ? "…" : ""}`;
        }
        case "i32[]":
        case "f32[]":
        case "f64[]": {
            const a = value as unknown[];
            const shown = a.slice(0, 16).map((x) => String(x)).join(", ");
            return `[${a.length}] ${shown}${a.length > 16 ? ", …" : ""}`;
        }
        default:
            return String(value);
    }
}

export function floatBits32(v: number): number {
    const b = Buffer.alloc(4);
    b.writeFloatLE(v, 0);
    return b.readUInt32LE(0);
}

export function floatBits64(v: number): bigint {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v, 0);
    return b.readBigUInt64LE(0);
}

/** Distance in ulps between two f64 bit patterns (ordered-integer keys). */
export function ulpDiff64(a: bigint, b: bigint): bigint {
    const key = (bits: bigint): bigint =>
        (bits & (1n << 63n)) !== 0n ? ~bits : bits | (1n << 63n);
    const d = key(a) - key(b);
    return d < 0n ? -d : d;
}

function valuesEqual(kind: FieldKind, a: unknown, b: unknown): { ok: boolean; note: string } {
    if (kind === "f64[]") {
        const aa = a as number[];
        const bb = b as number[];
        if (aa.length !== bb.length) return { ok: false, note: `length ${aa.length} != ${bb.length}` };
        for (let i = 0; i < aa.length; i++) {
            const d = ulpDiff64(floatBits64(aa[i]!), floatBits64(bb[i]!));
            if (d > 1n) return { ok: false, note: `index ${i}: ${aa[i]} vs ${bb[i]} (${d} ulp)` };
            if (d === 1n) return { ok: true, note: `index ${i} differs by 1 ulp (tolerated)` };
        }
        return { ok: true, note: "" };
    }
    if (kind === "f64") {
        const d = ulpDiff64(floatBits64(a as number), floatBits64(b as number));
        if (d === 0n) return { ok: true, note: "" };
        if (d === 1n) return { ok: true, note: "differs by 1 ulp (tolerated)" };
        return { ok: false, note: `${d} ulp apart` };
    }
    if (kind === "bytes") {
        const aa = a as Uint8Array;
        const bb = b as Uint8Array;
        if (aa.length !== bb.length) return { ok: false, note: `length ${aa.length} != ${bb.length}` };
        for (let i = 0; i < aa.length; i++) {
            if (aa[i] !== bb[i]) return { ok: false, note: `first differing byte at ${i}: ${aa[i]} vs ${bb[i]}` };
        }
        return { ok: true, note: "" };
    }
    if (kind === "i32[]" || kind === "f32[]") {
        const aa = a as number[];
        const bb = b as number[];
        if (aa.length !== bb.length) return { ok: false, note: `length ${aa.length} != ${bb.length}` };
        for (let i = 0; i < aa.length; i++) {
            const same = kind === "f32[]" ? floatBits32(aa[i]!) === floatBits32(bb[i]!) : aa[i] === bb[i];
            if (!same) return { ok: false, note: `index ${i}: ${aa[i]} vs ${bb[i]}` };
        }
        return { ok: true, note: "" };
    }
    return { ok: a === b, note: a === b ? "" : "values differ" };
}

export interface GoldenDriver {
    name: string;
    generate(): Promise<GoldenEntry[]>;
    /** One record for --full schemas; defaults to generate() + find. */
    generateOne?(id: string): Promise<GoldenEntry | undefined>;
}

/**
 * Runs a driver: writes golden/<name>.bin, or with --full <id> diffs the
 * expected payload against the Blood bytes in golden/out/<id>.bin field by
 * field (f64 may differ by 1 ulp; everything else exact). Returns exit code.
 */
export async function runDriver(driver: GoldenDriver, args: string[]): Promise<number> {
    const fullAt = args.indexOf("--full");
    if (fullAt >= 0) {
        const id = args[fullAt + 1];
        if (!id) {
            console.error(`usage: run.ts ${driver.name} --full <id>`);
            return 2;
        }
        const entry = driver.generateOne ? await driver.generateOne(id) : (await driver.generate()).find((e) => e.id === id);
        if (!entry) {
            console.error(`no such record: ${id}`);
            return 2;
        }
        const schema = entry.writer.fields.map((f) => ({ label: f.label, kind: f.kind }));
        const expected = (await readGolden(driver.name)).find((r) => r.id === id);
        if (!expected) {
            console.error(`record ${id} not in ${goldenFile(driver.name)}; regenerate first`);
            return 2;
        }
        const expectedFields = decodeFields(expected.payload, schema);
        const outPath = path.join(goldenDir(), "out", `${outFileName(id)}.bin`);
        if (!existsSync(outPath)) {
            console.log(`expected fields for ${id} (no Blood bytes at ${outPath}):`);
            for (const f of expectedFields) console.log(`  ${f.label} ${f.kind} = ${formatValue(f.kind, f.value)}`);
            return 0;
        }
        const actualPayload = await readFile(outPath);
        let actualFields: Field[];
        try {
            actualFields = decodeFields(actualPayload, schema);
        } catch (err) {
            console.log(`cannot decode Blood bytes with the ${id} schema: ${err instanceof Error ? err.message : err}`);
            console.log(`expected ${expected.payload.length} bytes, actual ${actualPayload.length} bytes`);
            return 1;
        }
        let failed = false;
        for (let i = 0; i < schema.length; i++) {
            const ef = expectedFields[i]!;
            const af = actualFields[i]!;
            const r = valuesEqual(ef.kind, ef.value, af.value);
            if (!r.ok) failed = true;
            const mark = r.ok ? (r.note ? "ok~" : "ok ") : "DIFF";
            console.log(
                `${mark} ${ef.label} ${ef.kind}: expected ${formatValue(ef.kind, ef.value)} | actual ${formatValue(af.kind, af.value)}${r.note ? ` (${r.note})` : ""}`,
            );
        }
        return failed ? 1 : 0;
    }
    const entries = await driver.generate();
    const file = await writeGolden(driver.name, entries);
    console.log(`${driver.name}: wrote ${entries.length} records to ${file}`);
    return 0;
}
