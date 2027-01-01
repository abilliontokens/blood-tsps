// `timer_*` imports: the page's `setTimeout` registry. Each timer carries
// a Blood kind; firing reports (kind, handle id) back through the bridge,
// which the shell routes to the renderer completions. Handle ids are
// nonzero and unique for the page's lifetime.
import type { HostBridge } from "./bridge";

export function timerImports(bridge: HostBridge) {
    let nextId = 1;
    const timers = new Map<number, number>();
    return {
        timer_set_timeout: (kind: number, delayMs: number): number => {
            const id = nextId;
            nextId += 1;
            const handle = setTimeout(() => {
                timers.delete(id);
                bridge.timerFired(kind, id);
            }, Math.max(0, delayMs));
            timers.set(id, handle);
            return id;
        },
        timer_clear_timeout: (id: number) => {
            const handle = timers.get(id);
            if (handle !== undefined) {
                clearTimeout(handle);
                timers.delete(id);
            }
        },
        timer_pending_count: (): number => timers.size,
    };
}
