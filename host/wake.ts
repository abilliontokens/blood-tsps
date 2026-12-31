// `wake_*` imports: the screen wake lock (`navigator.wakeLock`). The page
// holds at most one lock; requests settle back into Blood with their serial,
// platform releases and page-lifecycle events (visibility, pagehide/freeze,
// pageshow/resume, gestures) route to the wake-lock exports.
import type { HostBridge, WasmEnv } from "./bridge";

interface WakeLockSentinelLike {
    release(): Promise<void>;
    addEventListener(type: "release", listener: () => void): void;
}

export class WakeLockHost {
    private sentinel: WakeLockSentinelLike | null = null;
    private ownRelease = false;
    private installed = false;

    constructor(private readonly bridge: HostBridge) {}

    private visible(): boolean {
        return document.visibilityState === "visible";
    }

    imports(_env: WasmEnv) {
        return {
            wake_supported: (): number => {
                const nav = navigator as Navigator & { wakeLock?: { request?: unknown } };
                return nav.wakeLock && typeof nav.wakeLock.request === "function" ? 1 : 0;
            },
            wake_request: (serial: number) => {
                void this.request(serial);
            },
            wake_release: () => {
                const sentinel = this.sentinel;
                if (!sentinel) return;
                this.sentinel = null;
                this.ownRelease = true;
                void sentinel.release().catch(() => {});
            },
        };
    }

    private async request(serial: number): Promise<void> {
        const wakeLock = (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> } }).wakeLock;
        if (!wakeLock || typeof wakeLock.request !== "function") {
            this.bridge.wakeLockSettled(serial, false, this.visible());
            return;
        }
        if (this.sentinel) {
            this.bridge.wakeLockSettled(serial, true, this.visible());
            return;
        }
        try {
            const lock = await wakeLock.request("screen");
            if (this.sentinel) {
                // A lock is already held; this one is surplus.
                try {
                    await lock.release();
                } catch {}
                this.bridge.wakeLockSettled(serial, true, this.visible());
                return;
            }
            this.sentinel = lock;
            lock.addEventListener("release", () => {
                if (this.sentinel === lock) this.sentinel = null;
                const own = this.ownRelease;
                this.ownRelease = false;
                if (!own) this.bridge.wakeLockReleased(this.visible());
            });
            this.bridge.wakeLockSettled(serial, true, this.visible());
        } catch {
            this.bridge.wakeLockSettled(serial, false, this.visible());
        }
    }

    /** Page-lifecycle listeners; call after the client has started. */
    install(): void {
        if (this.installed) return;
        this.installed = true;
        document.addEventListener("visibilitychange", () => {
            this.bridge.wakeVisibility(this.visible());
        });
        window.addEventListener("pagehide", (event) => this.bridge.pageHide(event.persisted));
        window.addEventListener("beforeunload", () => this.bridge.beforeUnload());
        document.addEventListener("freeze", () => this.bridge.wakePageHide());
        window.addEventListener("pageshow", () => this.bridge.wakePageShow(this.visible()));
        document.addEventListener("resume", () => this.bridge.wakePageShow(this.visible()));
        const gesture = (): void => this.bridge.wakeGesture(this.visible());
        document.addEventListener("pointerdown", gesture, true);
        document.addEventListener("touchstart", gesture, true);
        document.addEventListener("keydown", gesture, true);
    }
}
