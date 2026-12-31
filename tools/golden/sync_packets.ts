// Golden "sync_packets": real player/NPC sync packets produced by the
// server encoder (ClientProtocol) and decoded by the original TS client
// decoders. The Blood side feeds the identical packet bytes (embedded in
// sync_packets_tests.blood) through the ported decoders and writes the same
// field sequence.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

const UNDEF = -9999;

function u(v: number | undefined): number {
    return v === undefined ? UNDEF : v | 0;
}

function b(v: boolean | undefined): number {
    return v === true ? 1 : 0;
}

type AnyRecord = Record<string, unknown>;

async function loadOriginals() {
    const client = path.join(tspsDir(), "client");
    const server = path.join(tspsDir(), "server", "src", "main", "typescript");
    // Dynamic imports: the originals live outside this repo at a runtime path.
    const protocol = (await import(
        pathToFileURL(path.join(server, "elvarg", "net", "protocol", "ClientProtocol.ts")).href
    )) as AnyRecord;
    const ctxMod = (await import(
        pathToFileURL(path.join(client, "game", "sync", "PlayerSyncContext.ts")).href
    )) as AnyRecord;
    const playerDecMod = (await import(
        pathToFileURL(path.join(client, "game", "sync", "PlayerUpdateDecoder.ts")).href
    )) as AnyRecord;
    const npcDecMod = (await import(
        pathToFileURL(path.join(client, "game", "sync", "NpcUpdateDecoder.ts")).href
    )) as AnyRecord;
    return { protocol, ctxMod, playerDecMod, npcDecMod };
}

function writePlayerFrame(w: Writer, frame: AnyRecord): void {
    w.i32("base_x", frame.baseX as number);
    w.i32("base_y", frame.baseY as number);
    w.i32("local_index", frame.localIndex as number);
    w.i32("loop_cycle", frame.loopCycle as number);
    w.i32("client_cycle", frame.clientCycle as number);

    const removals = frame.removals as AnyRecord[];
    w.i32("removals_count", removals.length);
    for (const r of removals) w.i32("removal_index", r.index as number);

    const spawns = frame.spawns as AnyRecord[];
    w.i32("spawns_count", spawns.length);
    for (const s of spawns) {
        const tile = s.tile as AnyRecord;
        w.i32("spawn_index", s.index as number);
        w.i32("spawn_x", tile.x as number);
        w.i32("spawn_y", tile.y as number);
        w.i32("spawn_level", tile.level as number);
        w.i32("spawn_preserve", b(s.preserveQueue as boolean));
        w.i32("spawn_needs_appearance", b(s.needsAppearance as boolean));
        w.i32("spawn_world_view", u(s.worldViewId as number | undefined));
    }

    const movements = frame.movements as AnyRecord[];
    w.i32("movements_count", movements.length);
    for (const m of movements) {
        const tile = m.tile as AnyRecord;
        w.i32("move_index", m.index as number);
        w.str("move_mode", m.mode as string);
        w.i32("move_x", tile.x as number);
        w.i32("move_y", tile.y as number);
        w.i32("move_level", tile.level as number);
        w.i32("move_has_sub_x", m.subX === undefined ? 0 : 1);
        w.i32("move_sub_x", u(m.subX as number | undefined));
        w.i32("move_has_sub_y", m.subY === undefined ? 0 : 1);
        w.i32("move_sub_y", u(m.subY as number | undefined));
        const delta = m.delta as AnyRecord | undefined;
        w.i32("move_has_delta", delta === undefined ? 0 : 1);
        w.i32("move_dx", delta === undefined ? UNDEF : (delta.dx as number));
        w.i32("move_dy", delta === undefined ? UNDEF : (delta.dy as number));
        w.i32("move_has_running", m.running === undefined ? 0 : 1);
        w.i32("move_running", b(m.running as boolean | undefined));
        w.i32("move_snap", b(m.snap as boolean | undefined));
        w.i32("move_turned", b(m.turned as boolean | undefined));
        w.i32("move_has_orientation", m.orientation === undefined ? 0 : 1);
        w.i32("move_orientation", u(m.orientation as number | undefined));
        w.i32("move_has_rotation", m.rotation === undefined ? 0 : 1);
        w.i32("move_rotation", u(m.rotation as number | undefined));
        w.i32("move_apply_after_blocks", b(m.applyAfterBlocks as boolean | undefined));
        const dirs = m.directions as number[] | undefined;
        w.i32("move_directions_count", dirs === undefined ? -1 : dirs.length);
        if (dirs !== undefined) for (const d of dirs) w.i32("move_dir", d);
        const travs = m.traversals as number[] | undefined;
        w.i32("move_traversals_count", travs === undefined ? -1 : travs.length);
        if (travs !== undefined) for (const t of travs) w.i32("move_traversal", t);
    }

    const blocks = frame.updateBlocks as Map<number, AnyRecord>;
    w.i32("blocks_count", blocks.size);
    for (const [index, blk] of blocks) {
        w.i32("block_index", index);
        const anim = blk.animation as AnyRecord | undefined;
        w.i32("has_animation", anim === undefined ? 0 : 1);
        if (anim !== undefined) {
            w.i32("anim_seq_id", anim.seqId as number);
            w.i32("anim_delay", anim.delay as number);
        }
        const spots = blk.spotAnimations as AnyRecord[] | undefined;
        w.i32("spot_animations_count", spots === undefined ? -1 : spots.length);
        if (spots !== undefined) {
            for (const s of spots) {
                w.i32("spot_slot", u(s.slot as number | undefined));
                w.i32("spot_id", s.id as number);
                w.i32("spot_delay", s.delay as number);
                w.i32("spot_height", s.height as number);
            }
        }
        const spot1 = blk.spotAnimation as AnyRecord | undefined;
        w.i32("has_spot_animation", spot1 === undefined ? 0 : 1);
        if (spot1 !== undefined) {
            w.i32("spot1_slot", u(spot1.slot as number | undefined));
            w.i32("spot1_id", spot1.id as number);
            w.i32("spot1_delay", spot1.delay as number);
            w.i32("spot1_height", spot1.height as number);
        }
        const fm = blk.forcedMovement as AnyRecord | undefined;
        w.i32("has_forced_movement", fm === undefined ? 0 : 1);
        if (fm !== undefined) {
            w.i32("fm_start_dx", fm.startDeltaX as number);
            w.i32("fm_start_dy", fm.startDeltaY as number);
            w.i32("fm_end_dx", fm.endDeltaX as number);
            w.i32("fm_end_dy", fm.endDeltaY as number);
            w.i32("fm_start_tile_x", u(fm.startTileX as number | undefined));
            w.i32("fm_start_tile_y", u(fm.startTileY as number | undefined));
            w.i32("fm_end_tile_x", u(fm.endTileX as number | undefined));
            w.i32("fm_end_tile_y", u(fm.endTileY as number | undefined));
            w.i32("fm_start_cycle", fm.startCycle as number);
            w.i32("fm_end_cycle", fm.endCycle as number);
            w.i32("fm_direction", fm.direction as number);
        }
        w.i32("face_entity", u(blk.faceEntity as number | undefined));
        w.i32("face_dir", u(blk.faceDir as number | undefined));
        w.i32("has_forced_chat", blk.forcedChat === undefined ? 0 : 1);
        if (blk.forcedChat !== undefined) w.str("forced_chat", blk.forcedChat as string);
        const chat = blk.chat as AnyRecord | undefined;
        w.i32("has_chat", chat === undefined ? 0 : 1);
        if (chat !== undefined) {
            w.i32("chat_color", chat.color as number);
            w.i32("chat_effect", chat.effect as number);
            w.i32("chat_player_type", chat.playerType as number);
            w.i32("chat_auto_chat", b(chat.autoChat as boolean));
            w.str("chat_text", chat.text as string);
            const extra = chat.extra as Uint8Array | undefined;
            w.i32("chat_extra_len", extra === undefined ? -1 : extra.length);
            if (extra !== undefined) w.bytes("chat_extra", extra);
        }
        const appearance = blk.appearance as AnyRecord | undefined;
        w.i32("has_appearance", appearance === undefined ? 0 : 1);
        if (appearance !== undefined) w.bytes("appearance_payload", appearance.payload as Uint8Array);
        const actions = blk.actions as string[] | undefined;
        w.i32("has_actions", actions === undefined ? 0 : 1);
        if (actions !== undefined) {
            w.str("action0", actions[0] as string);
            w.str("action1", actions[1] as string);
            w.str("action2", actions[2] as string);
        }
        w.i32("movement_type", u(blk.movementType as number | undefined));
        w.i32("movement_flag", u(blk.movementFlag as number | undefined));
        const co = blk.colorOverride as AnyRecord | undefined;
        w.i32("has_color_override", co === undefined ? 0 : 1);
        if (co !== undefined) {
            w.i32("co_start_cycle", co.startCycle as number);
            w.i32("co_end_cycle", co.endCycle as number);
            w.i32("co_hue", co.hue as number);
            w.i32("co_sat", co.sat as number);
            w.i32("co_lum", co.lum as number);
            w.i32("co_amount", co.amount as number);
        }
        const hits = blk.hitsplats as AnyRecord[] | undefined;
        w.i32("hitsplats_count", hits === undefined ? -1 : hits.length);
        if (hits !== undefined) {
            for (const h of hits) {
                w.i32("hit_type", h.type as number);
                w.i32("hit_damage", h.damage as number);
                w.i32("hit_type2", h.type2 as number);
                w.i32("hit_damage2", h.damage2 as number);
                w.i32("hit_delay_cycles", h.delayCycles as number);
                w.i32("hit_current_hp", u(h.currentHp as number | undefined));
                w.i32("hit_max_hp", u(h.maxHp as number | undefined));
            }
        }
        for (const key of ["primaryHit", "secondaryHit", "tertiaryHit", "quaternaryHit"]) {
            const hit = blk[key] as AnyRecord | undefined;
            w.i32(key + "_present", hit === undefined ? 0 : 1);
            if (hit !== undefined) {
                w.i32(key + "_type", hit.type as number);
                w.i32(key + "_damage", hit.damage as number);
            }
        }
        const bars = blk.healthBars as AnyRecord[] | undefined;
        w.i32("health_bars_count", bars === undefined ? -1 : bars.length);
        if (bars !== undefined) {
            for (const bar of bars) {
                w.i32("bar_id", bar.id as number);
                w.i32("bar_cycle", bar.cycle as number);
                w.i32("bar_health", bar.health as number);
                w.i32("bar_health2", bar.health2 as number);
                w.i32("bar_cycle_offset", bar.cycleOffset as number);
                w.i32("bar_removed", b(bar.removed as boolean | undefined));
            }
        }
    }
}

function writeNpcFrame(w: Writer, frame: AnyRecord): void {
    const spawns = frame.spawns as AnyRecord[];
    w.i32("spawns_count", spawns.length);
    for (const s of spawns) {
        w.i32("spawn_npc_id", s.npcId as number);
        w.i32("spawn_type_id", s.typeId as number);
        w.i32("spawn_tile_x", s.tileX as number);
        w.i32("spawn_tile_y", s.tileY as number);
        w.i32("spawn_level", s.level as number);
        w.i32("spawn_rot", s.rot as number);
        w.i32("spawn_teleport", b(s.teleport as boolean));
        w.i32("spawn_world_view", s.worldViewId as number);
    }
    const removals = frame.removals as number[];
    w.i32("removals_count", removals.length);
    for (const r of removals) w.i32("removal_id", r);
    const movements = frame.movements as AnyRecord[];
    w.i32("movements_count", movements.length);
    for (const m of movements) {
        w.i32("move_npc_id", m.npcId as number);
        const dirs = m.directions as number[];
        w.i32("move_directions_count", dirs.length);
        for (const d of dirs) w.i32("move_dir", d);
        const travs = m.traversals as number[];
        w.i32("move_traversals_count", travs.length);
        for (const t of travs) w.i32("move_traversal", t);
    }
    const localIds = frame.localNpcIds as number[];
    w.i32("local_ids_count", localIds.length);
    for (const id of localIds) w.i32("local_id", id);

    const blocks = frame.updateBlocks as Map<number, AnyRecord>;
    w.i32("blocks_count", blocks.size);
    for (const [npcId, blk] of blocks) {
        w.i32("block_npc_id", npcId);
        w.i32("face_entity", u(blk.faceEntity as number | undefined));
        const hits = blk.hitsplats as AnyRecord[] | undefined;
        w.i32("hitsplats_count", hits === undefined ? -1 : hits.length);
        if (hits !== undefined) {
            for (const h of hits) {
                w.i32("hit_type", h.type as number);
                w.i32("hit_damage", h.damage as number);
                w.i32("hit_type2", h.type2 as number);
                w.i32("hit_damage2", h.damage2 as number);
                w.i32("hit_delay_cycles", h.delayCycles as number);
            }
        }
        const bars = blk.healthBars as AnyRecord[] | undefined;
        w.i32("health_bars_count", bars === undefined ? -1 : bars.length);
        if (bars !== undefined) {
            for (const bar of bars) {
                w.i32("bar_id", bar.id as number);
                w.i32("bar_cycle", bar.cycle as number);
                w.i32("bar_health", bar.health as number);
                w.i32("bar_health2", bar.health2 as number);
                w.i32("bar_cycle_offset", bar.cycleOffset as number);
                w.i32("bar_removed", b(bar.removed as boolean | undefined));
            }
        }
        const spots = blk.spotAnims as AnyRecord[] | undefined;
        w.i32("spot_anims_count", spots === undefined ? -1 : spots.length);
        if (spots !== undefined) {
            for (const s of spots) {
                w.i32("spot_slot", s.slot as number);
                w.i32("spot_id", s.id as number);
                w.i32("spot_height", s.height as number);
                w.i32("spot_delay_cycles", s.delayCycles as number);
            }
        }
        const seq = blk.seq as AnyRecord | undefined;
        w.i32("has_seq", seq === undefined ? 0 : 1);
        if (seq !== undefined) {
            w.i32("seq_id", seq.id as number);
            w.i32("seq_delay", seq.delay as number);
        }
        const icons = blk.headIcons as AnyRecord[] | undefined;
        w.i32("head_icons_count", icons === undefined ? -1 : icons.length);
        if (icons !== undefined) {
            for (const icon of icons) {
                w.i32("icon_archive_id", icon.archiveId as number);
                w.i32("icon_sprite_id", icon.spriteId as number);
            }
        }
        const fm = blk.exactMove as AnyRecord | undefined;
        w.i32("has_exact_move", fm === undefined ? 0 : 1);
        if (fm !== undefined) {
            w.i32("fm_start_dx", fm.startDeltaX as number);
            w.i32("fm_start_dy", fm.startDeltaY as number);
            w.i32("fm_end_dx", fm.endDeltaX as number);
            w.i32("fm_end_dy", fm.endDeltaY as number);
            w.i32("fm_start_cycle", fm.startCycle as number);
            w.i32("fm_end_cycle", fm.endCycle as number);
            w.i32("fm_direction", fm.direction as number);
        }
        const ft = blk.faceTile as AnyRecord | undefined;
        w.i32("has_face_tile", ft === undefined ? 0 : 1);
        if (ft !== undefined) {
            w.i32("face_tile_x", ft.x as number);
            w.i32("face_tile_y", ft.y as number);
        }
        const fa = blk.faceAngle as AnyRecord | undefined;
        w.i32("has_face_angle", fa === undefined ? 0 : 1);
        if (fa !== undefined) {
            w.i32("face_angle", fa.angle as number);
            w.i32("face_angle_instant", b(fa.instant as boolean));
        }
        const mc = blk.modelCustomisation as AnyRecord[] | undefined;
        w.i32("model_customisation_count", mc === undefined ? -1 : mc.length);
        if (mc !== undefined) {
            for (const e of mc) {
                w.i32("mc_slot", e.slot as number);
                w.i32("mc_model_id", e.modelId as number);
            }
        }
        const tc = blk.typeCustomisation as AnyRecord | undefined;
        w.i32("has_type_customisation", tc === undefined ? 0 : 1);
        if (tc !== undefined) {
            const models = tc.models as number[] | undefined;
            w.i32("tc_models_count", models === undefined ? -1 : models.length);
            if (models !== undefined) for (const m of models) w.i32("tc_model", m);
            const recolours = tc.recolours as AnyRecord[] | undefined;
            w.i32("tc_recolours_count", recolours === undefined ? -1 : recolours.length);
            if (recolours !== undefined) {
                for (const r of recolours) {
                    w.i32("tc_recolour_from", r.from as number);
                    w.i32("tc_recolour_to", r.to as number);
                }
            }
            w.i32("tc_has_name", tc.name === undefined ? 0 : 1);
            if (tc.name !== undefined) w.str("tc_name", tc.name as string);
            w.i32("tc_combat_level", u(tc.combatLevel as number | undefined));
            w.i32("tc_has_no_ops", tc.noOps === undefined ? 0 : 1);
            w.i32("tc_no_ops", b(tc.noOps as boolean | undefined));
            w.i32("tc_has_size", tc.size === undefined ? 0 : 1);
            if (tc.size !== undefined) w.f64("tc_size", tc.size as number);
            w.i32("tc_like", u(tc.like as number | undefined));
        }
        w.i32("enabled_ops", u(blk.enabledOps as number | undefined));
        const bas = blk.baseAnimations as AnyRecord[] | undefined;
        w.i32("base_animations_count", bas === undefined ? -1 : bas.length);
        if (bas !== undefined) {
            for (const e of bas) {
                w.i32("ba_slot", e.slot as number);
                w.i32("ba_seq_id", e.seqId as number);
            }
        }
        const tr = blk.transparency as AnyRecord | undefined;
        w.i32("has_transparency", tr === undefined ? 0 : 1);
        if (tr !== undefined) {
            w.i32("tr_start_cycle", tr.startCycle as number);
            w.i32("tr_end_cycle", tr.endCycle as number);
            w.i32("tr_from", tr.from as number);
            w.i32("tr_to", tr.to as number);
        }
        w.i32("has_say", blk.say === undefined ? 0 : 1);
        if (blk.say !== undefined) w.str("say", blk.say as string);
        const co = blk.colorOverride as AnyRecord | undefined;
        w.i32("has_color_override", co === undefined ? 0 : 1);
        if (co !== undefined) {
            w.i32("co_start_cycle", co.startCycle as number);
            w.i32("co_end_cycle", co.endCycle as number);
            w.i32("co_hue", co.hue as number);
            w.i32("co_sat", co.sat as number);
            w.i32("co_lum", co.lum as number);
            w.i32("co_amount", co.amount as number);
        }
    }
}

const driver: GoldenDriver = {
    name: "sync_packets",
    async generate(): Promise<GoldenEntry[]> {
        const { protocol, ctxMod, playerDecMod, npcDecMod } = await loadOriginals();
        const createPlayerSyncState = protocol.createPlayerSyncState as (a: number, b: unknown) => unknown;
        const encodePlayerSync = protocol.encodePlayerSync as (...args: unknown[]) => Buffer;
        const createNpcSyncState = protocol.createNpcSyncState as () => unknown;
        const encodeNpcSync = protocol.encodeNpcSync as (...args: unknown[]) => Buffer;
        const PlayerSyncContext = ctxMod.PlayerSyncContext as new () => AnyRecord;
        const PlayerUpdateDecoder = playerDecMod.PlayerUpdateDecoder as new () => AnyRecord;
        const NpcUpdateDecoder = npcDecMod.NpcUpdateDecoder as new () => AnyRecord;

        const entries: GoldenEntry[] = [];

        const playerPayload = (packet: Buffer): Uint8Array => {
            const data = packet.subarray(3);
            const length = data.readUInt16BE(10);
            return data.subarray(12, 12 + length);
        };

        // Player scenario A: spawn, then teleport + forced movement.
        {
            const BASE = { x: 3168, y: 3360 };
            const ground = { x: 3220, y: 3414, level: 0 };
            const state = createPlayerSyncState(1, ground);
            const ctx = new PlayerSyncContext();
            (ctx.setBase as (x: number, y: number) => void)(BASE.x, BASE.y);
            (ctx.setLocalIndex as (i: number) => void)(1);
            (ctx.activate as (i: number, t: unknown) => void)(1, ground);
            const flags = ctx.flags as Uint8Array;
            for (const empty of ctx.emptyIndices as number[]) flags[empty] = 1;
            const view: AnyRecord = { index: 1, ...ground, appearance: Buffer.alloc(0) };
            const decoder = new PlayerUpdateDecoder();
            const run = (tick: number, id: string) => {
                const payload = playerPayload(encodePlayerSync(1, BASE.x, BASE.y, tick, [view], state) as Buffer);
                const frame = (decoder.decode as (p: Uint8Array, c: unknown, o: unknown) => AnyRecord)(payload, ctx, {
                    packetSize: payload.length,
                    loopCycle: tick,
                });
                const w = new Writer();
                writePlayerFrame(w, frame);
                entries.push({ id, writer: w });
            };
            run(1, "player-a1");
            view.level = 3;
            view.forcedMovement = {
                startDeltaX: 0, startDeltaY: 0, endDeltaX: -1, endDeltaY: 0,
                startCycleOffset: 0, endCycleOffset: 45, direction: 1536,
            };
            run(2, "player-a2");
        }

        // Player scenario B: walk, run with update blocks, second spawn.
        {
            const BASE = { x: 3168, y: 3360 };
            const start = { x: 3220, y: 3414, level: 0 };
            const state = createPlayerSyncState(1, start);
            const ctx = new PlayerSyncContext();
            (ctx.setBase as (x: number, y: number) => void)(BASE.x, BASE.y);
            (ctx.setLocalIndex as (i: number) => void)(1);
            (ctx.activate as (i: number, t: unknown) => void)(1, start);
            const flags = ctx.flags as Uint8Array;
            for (const empty of ctx.emptyIndices as number[]) flags[empty] = 1;
            const view: AnyRecord = { index: 1, ...start, appearance: Buffer.alloc(0) };
            const view2: AnyRecord = { index: 2, x: 3200, y: 3400, level: 0, appearance: Buffer.alloc(0) };
            const decoder = new PlayerUpdateDecoder();
            const run = (tick: number, id: string, views: unknown[]) => {
                const payload = playerPayload(encodePlayerSync(1, BASE.x, BASE.y, tick, views, state) as Buffer);
                const frame = (decoder.decode as (p: Uint8Array, c: unknown, o: unknown) => AnyRecord)(payload, ctx, {
                    packetSize: payload.length,
                    loopCycle: tick,
                    clientCycle: tick * 50,
                });
                const w = new Writer();
                writePlayerFrame(w, frame);
                entries.push({ id, writer: w });
            };
            run(1, "player-b1", [view]);
            view.x = 3221;
            run(2, "player-b2", [view]);
            view.x = 3223;
            view.y = 3416;
            view.animation = { id: 829, delay: 2 };
            view.graphics = [{ id: 131, height: 50, delay: 3, slot: 2 }];
            view.hits = [{ type: 2, damage: 17 }];
            view.health = { current: 40, max: 99 };
            view.faceDirection = 1024;
            view.interactionIndex = 65538;
            view.forcedChat = "Hello there";
            view.tint = { startCycle: 100, endCycle: 160, hue: 40, saturation: 60, lightness: 30, weight: 90 };
            run(3, "player-b3", [view]);
            delete view.animation;
            delete view.graphics;
            delete view.hits;
            delete view.health;
            delete view.faceDirection;
            delete view.interactionIndex;
            delete view.forcedChat;
            delete view.tint;
            run(4, "player-b4", [view, view2]);
        }

        // NPC scenario A: world-view spawns.
        {
            const decoder = new NpcUpdateDecoder();
            const state = createNpcSyncState();
            const worldViewBase = (id: number): { x: number; y: number } | undefined =>
                id === 3000 ? { x: 9600, y: 9600 } : id === 3001 ? { x: 9728, y: 9728 } : undefined;
            const base: AnyRecord = { level: 0, rotation: 0, walkDirection: -1, runDirection: -1, appearance: Buffer.alloc(0) };
            const packet = encodeNpcSync(
                1,
                { x: 3200, y: 3200, level: 0 },
                [
                    { ...base, index: 10, typeId: 100, x: 9610, y: 9620, worldView: 3000 },
                    { ...base, index: 11, typeId: 101, x: 9728 + 5, y: 9728 + 7, worldView: 3001 },
                    { ...base, index: 12, typeId: 102, x: 3204, y: 3206 },
                ],
                state,
                { x: 9610, y: 9620, level: 0 },
                worldViewBase,
            ) as Buffer;
            const payload = packet.subarray(14);
            const frame = (decoder.decode as (p: Uint8Array, o: unknown) => AnyRecord)(payload, {
                large: (packet[7] & 1) !== 0,
                crossFloor: (packet[7] & 2) !== 0,
                loopCycle: 1,
                clientCycle: 1,
                localTileX: 9610,
                localTileY: 9620,
                rootTileX: 3200,
                rootTileY: 3200,
                level: 0,
                worldViewBase,
            });
            const w = new Writer();
            writeNpcFrame(w, frame);
            entries.push({ id: "npc-a1", writer: w });
        }

        // NPC scenario B: spawn, walk + blocks, run, removal.
        {
            const decoder = new NpcUpdateDecoder();
            const state = createNpcSyncState();
            const view: AnyRecord = {
                index: 7, typeId: 1325, x: 3204, y: 3206, level: 0,
                rotation: 1024, walkDirection: -1, runDirection: -1,
                appearance: Buffer.alloc(0),
            };
            const run = (tick: number, id: string, clientCycle: number, views: unknown[]) => {
                const packet = encodeNpcSync(tick, { x: 3200, y: 3200, level: 0 }, views, state) as Buffer;
                const payload = packet.subarray(14);
                const frame = (decoder.decode as (p: Uint8Array, o: unknown) => AnyRecord)(payload, {
                    large: (packet[7] & 1) !== 0,
                    crossFloor: (packet[7] & 2) !== 0,
                    loopCycle: 1,
                    clientCycle,
                    localTileX: 3200,
                    localTileY: 3200,
                    rootTileX: 3200,
                    rootTileY: 3200,
                    level: 0,
                });
                const w = new Writer();
                writeNpcFrame(w, frame);
                entries.push({ id, writer: w });
            };
            run(1, "npc-b1", 1, [view]);
            view.y = 3207;
            view.walkDirection = 6;
            view.animation = { id: 4400, delay: 1 };
            view.hits = [{ type: 1, damage: 9, delay: 2 }];
            view.health = { current: 22, max: 50 };
            view.faceTile = { x: 3210, y: 3210 };
            view.headIcon = 1;
            run(2, "npc-b2", 50, [view]);
            delete view.animation;
            delete view.hits;
            delete view.health;
            delete view.faceTile;
            delete view.headIcon;
            view.walkDirection = 7;
            view.runDirection = 7;
            view.x = 3206;
            view.y = 3209;
            run(3, "npc-b3", 100, [view]);
            run(4, "npc-b4", 150, []);
        }

        return entries;
    },
};

export default driver;
