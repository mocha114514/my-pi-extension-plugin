import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

/** Let each Pi host supply its own SDK modules. Expose only the panel's capture callback. */
export default async function proseProbe(pi: ExtensionAPI) {
    const { bindBtwCapture } = await import("../../../mpep/btw/binding/main.ts");
    bindBtwCapture(pi, {
        bind(_ctx, capture) { pi.events.emit("test:btw-capture", capture); },
        reset() {},
        dispose() {},
    });
}
