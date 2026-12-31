// Golden "sync_appearance": appearance payloads produced by the server
// encoder, decoded by the original TS appearance decoder. The Blood side
// embeds the identical bytes in sync_appearance_tests.blood.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

type AnyRecord = Record<string, unknown>;

async function loadOriginals() {
    const client = path.join(tspsDir(), "client");
    const server = path.join(tspsDir(), "server", "src", "main", "typescript");
    // Dynamic imports: the originals live outside this repo at a runtime path.
    const protocol = (await import(
        pathToFileURL(path.join(server, "elvarg", "net", "protocol", "ClientProtocol.ts")).href
    )) as AnyRecord;
    const appearance = (await import(
        pathToFileURL(path.join(client, "game", "sync", "AppearanceDecoder.ts")).href
    )) as AnyRecord;
    return { protocol, appearance };
}

function writeDecoded(w: Writer, d: AnyRecord): void {
    w.i32("gender", d.gender as number);
    w.i32("pronouns", d.pronouns as number);
    w.i32("head_icon_pk", d.headIconPk as number);
    w.i32("head_icon_prayer", d.headIconPrayer as number);
    w.i32("npc_transformation_id", d.npcTransformationId as number);
    const equipment = d.equipment as number[];
    w.i32("equipment_count", equipment.length);
    for (const v of equipment) w.i32("equipment", v);
    w.i32("jaw_item_id", d.jawItemId as number);
    const secondary = d.secondaryEquipment as number[];
    w.i32("secondary_count", secondary.length);
    for (const v of secondary) w.i32("secondary", v);
    const colors = d.colors as number[];
    w.i32("colors_count", colors.length);
    for (const v of colors) w.i32("color", v);
    const kits = d.kits as number[];
    w.i32("kits_count", kits.length);
    for (const v of kits) w.i32("kit", v);
    const anim = d.anim as AnyRecord;
    w.i32("anim_idle", anim.idle as number);
    w.i32("anim_turn_left", anim.turnLeft as number);
    w.i32("anim_turn_right", anim.turnRight as number);
    w.i32("anim_walk", anim.walk as number);
    w.i32("anim_walk_back", anim.walkBack as number);
    w.i32("anim_walk_left", anim.walkLeft as number);
    w.i32("anim_walk_right", anim.walkRight as number);
    w.i32("anim_run", anim.run as number);
    w.str("name", d.name as string);
    w.i32("combat_level", d.combatLevel as number);
    w.i32("skill_level", d.skillLevel as number);
    w.i32("is_hidden", d.isHidden === true ? 1 : 0);
    const actions = d.actions as string[];
    w.str("action0", actions[0] as string);
    w.str("action1", actions[1] as string);
    w.str("action2", actions[2] as string);
    w.i32("ammo_quantity", d.ammoQuantity as number);
    w.i32("ammo_item_id", d.ammoItemId as number);
    w.i32("ring_item_id", d.ringItemId as number);
    w.i32("weapon_quantity", d.weaponQuantity as number);
    const overrides = d.colorTextureOverrides as (AnyRecord | undefined)[];
    w.i32("overrides_count", overrides.length);
    for (let slot = 0; slot < 12; slot++) {
        const entry = overrides[slot];
        w.i32("override_present", entry === undefined ? 0 : 1);
        if (entry !== undefined) {
            const colors2 = entry.colors as (number | undefined)[] | null;
            w.i32("override_colors_count", colors2 === null ? -1 : colors2.length);
            if (colors2 !== null) {
                for (const v of colors2) w.i32("override_color", v === undefined ? -1 : v);
            }
            const textures = entry.textures as (number | undefined)[] | null;
            w.i32("override_textures_count", textures === null ? -1 : textures.length);
            if (textures !== null) {
                for (const v of textures) w.i32("override_texture", v === undefined ? -1 : v);
            }
        }
    }
}

const driver: GoldenDriver = {
    name: "sync_appearance",
    async generate(): Promise<GoldenEntry[]> {
        const { protocol, appearance } = await loadOriginals();
        const encodePlayerAppearance = protocol.encodePlayerAppearance as (...args: unknown[]) => Uint8Array;
        const decodeAppearanceBinary = appearance.decodeAppearanceBinary as (b: Uint8Array) => AnyRecord;
        const entries: GoldenEntry[] = [];

        const record = (id: string, bytes: Uint8Array) => {
            const decoded = decodeAppearanceBinary(bytes);
            const w = new Writer();
            writeDecoded(w, decoded);
            entries.push({ id, writer: w });
        };

        record(
            "motif",
            encodePlayerAppearance(
                {
                    gender: 0,
                    colors: [0, 0, 0, 0, 0],
                    kits: [0, 1, 2, 3, 4, 5, 6],
                    equip: [-1, 25712, -1, 25721, ...new Array(10).fill(-1)],
                    customisations: [
                        { wearpos: 1, textures: [[0, 66], [1, 88]] },
                        { wearpos: 3, textures: [[0, 66], [1, 65]] },
                    ],
                },
                "Motif",
                3,
                32,
                [9018, 9018, 9017, 9017, 9021, 9020, 9019],
            ),
        );

        record(
            "npc-transform",
            new Uint8Array([
                0, 255, 255, 255, 255, 0, 172,
                0, 0, 0, 0, 0,
                3, 40, 3, 55, 3, 51, 3, 52, 3, 53, 3, 54, 3, 56,
                84, 111, 98, 121, 0,
                3, 0, 32, 0, 0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 255, 255, 255, 255,
            ]),
        );

        record(
            "jaw",
            encodePlayerAppearance(
                {
                    gender: 1,
                    pronouns: 1,
                    colors: [4, 3, 2, 1, 0],
                    kits: [45, 292, 56, 61, 67, 70, 79],
                    equip: [1163, -1, -1, 4151, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1],
                },
                "Jaw",
                90,
                1500,
                [808, 823, 819, 820, 821, 822, 824],
            ),
        );

        return entries;
    },
};

export default driver;
