// Golden "skills": the full skill table from rs/skill/skills.ts and
// rs/skill/skillIcons.ts — counts/limits, the whole XP table, display
// order and ids, every skill name (plus out-of-range fallbacks), every
// icon sprite, and the lookup functions probed at their boundaries
// (every table entry -1/0/+1 xp, virtual and real; xp-for-level around
// both ends; remaining-xp over a fixed xp x target grid). One record,
// id "skills"; field order is the schema shared with
// pkg/tsps/golden/skills_tests.blood.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface SkillsModule {
    SKILL_COUNT: number;
    MAX_REAL_LEVEL: number;
    MAX_VIRTUAL_LEVEL: number;
    MAX_XP: number;
    XP_TABLE: readonly number[];
    SKILL_DISPLAY_ORDER: readonly number[];
    SKILL_IDS: readonly number[];
    getSkillName(id: number): string;
    getXpForLevel(level: number): number;
    getLevelForXp(xp: number, opts?: { virtual?: boolean }): number;
    getRemainingXp(xp: number, targetLevel: number): number;
}

interface SkillIconsModule {
    OVERALL_ICON_SPRITE: number;
    skillIconSprite(skill: number): number;
}

// Dynamic import by runtime path: the TSPS tree lives outside this project
// (see lib.ts header), so no static specifier can name it.
async function loadSkills(): Promise<SkillsModule & SkillIconsModule> {
    const client = path.join(tspsDir(), "client");
    const mod = (await import(
        pathToFileURL(path.join(client, "rs/skill/skills.ts")).href
    )) as SkillsModule;
    const icons = (await import(
        pathToFileURL(path.join(client, "rs/skill/skillIcons.ts")).href
    )) as SkillIconsModule;
    return { ...mod, ...icons };
}

export default {
    name: "skills",
    async generate(): Promise<GoldenEntry[]> {
        const m = await loadSkills();
        const w = new Writer();
        w.i32("skill_count", m.SKILL_COUNT);
        w.i32("max_real_level", m.MAX_REAL_LEVEL);
        w.i32("max_virtual_level", m.MAX_VIRTUAL_LEVEL);
        w.i32("max_xp", m.MAX_XP);
        w.i32s("xp_table", Array.from(m.XP_TABLE as number[]));
        w.i32s("display_order", (m.SKILL_DISPLAY_ORDER as number[]).slice());
        w.i32s("skill_ids", (m.SKILL_IDS as number[]).slice());
        for (let id = -2; id <= 25; id++) {
            w.str(`name_${id}`, m.getSkillName(id));
        }
        for (let id = 0; id < m.SKILL_COUNT; id++) {
            w.i32(`icon_${id}`, m.skillIconSprite(id));
        }
        w.i32("overall_icon", m.OVERALL_ICON_SPRITE);
        for (let level = -2; level <= 130; level++) {
            w.i32("xp_for_level", m.getXpForLevel(level));
        }
        const probes: number[] = [-5, 0, 1, 82, 83, 84, 200000000, 200000001];
        for (const xp of m.XP_TABLE as number[]) {
            probes.push(xp - 1, xp, xp + 1);
        }
        for (const xp of probes) {
            w.i32("level_for_xp_virtual", m.getLevelForXp(xp, { virtual: true }));
            w.i32("level_for_xp_real", m.getLevelForXp(xp, { virtual: false }));
        }
        for (const xp of [-5, 0, 83, 1000, 13034431, 200000000, 300000000]) {
            for (const target of [-1, 0, 1, 2, 99, 126, 127, 200]) {
                w.i32("remaining_xp", m.getRemainingXp(xp, target));
            }
        }
        return [{ id: "skills", writer: w }];
    },
} satisfies GoldenDriver;
