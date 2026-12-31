// Host replacement for `game/performance/PerformancePolicy.ts`, which the
// copied cache loader needs for three booleans. The full policy (with its
// RuneLite ConfigManager) stays with the game port; until then desktop gets
// the high preset's cache flags and handhelds get them off, matching
// `computePerformancePolicy`'s handheld overrides.
import { isIos, isSafari } from "../common/utils/DeviceUtil";

export interface PerformancePolicySubset {
    cacheFullDat2: boolean;
    cacheRestore: boolean;
    cachePrefetch: boolean;
}

export function getPerformancePolicy(): PerformancePolicySubset {
    const handheld = isIos || isSafari;
    return {
        cacheFullDat2: !handheld,
        cacheRestore: !handheld,
        cachePrefetch: !handheld,
    };
}
