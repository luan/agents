import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { ensureSelectionRegistry } from "@luan.sh/pi-libtui/selection";
import registerAnnotations from "./annotations/extension.ts";
import { registerCopyModeAction } from "./contributions/actions.ts";
import { registerCopyModeSettings } from "./config/settings.ts";
import { createCopyModeHost, type CopyModeHost } from "./runtime/copy-mode.ts";

const WIDGET_KEY = "pi-copy-mode.host";
// Bundled or repeated installs may load multiple copies. Only one loaded copy may own the
// action, settings, and widget; later copies stay inert until the owner's runtime shuts down.
// type-boundary: Global capability slots are checked for ownership before use.
type OwnershipBoundary = unknown;
const OWNER_KEY = Symbol.for("pi-copy-mode/owner/v1");

function claimOwnership(): (() => void) | undefined {
	const slots = globalThis as Record<PropertyKey, OwnershipBoundary>;
	if (slots[OWNER_KEY] !== undefined) return undefined;
	const token = Symbol("pi-copy-mode owner");
	slots[OWNER_KEY] = token;
	return () => {
		if (slots[OWNER_KEY] === token) Reflect.deleteProperty(slots, OWNER_KEY);
	};
}

class CopyModeWidget implements Component {
	readonly host: CopyModeHost;

	constructor(
		tui: TUI,
		ctx: ExtensionContext,
		private readonly onDispose: (host: CopyModeHost) => void,
	) {
		this.host = createCopyModeHost(tui, ctx);
	}

	render(): string[] {
		return [];
	}
	invalidate(): void {}
	dispose(): void {
		this.host.dispose();
		this.onDispose(this.host);
	}
}

export default function copyModeExtension(pi: ExtensionAPI): void {
	const release = claimOwnership();
	if (!release) return;
	registerAnnotations(pi);
	let host: CopyModeHost | undefined;
	let removeSelectionListener: (() => void) | undefined;
	const unregisterSettings = registerCopyModeSettings();
	// The loaded copy that owns the action may never receive session_start for the current TUI, and Pi
	// disposes widgets on reload and session replacement. Mounting on demand attaches it again.
	const mount = (ctx: ExtensionContext): CopyModeHost | undefined => {
		ctx.ui.setWidget(WIDGET_KEY, (tui) => {
			const widget = new CopyModeWidget(tui, ctx, (disposed) => {
				if (host === disposed) host = undefined;
			});
			host = widget.host;
			return widget;
		});
		return host;
	};
	const unregisterAction = registerCopyModeAction((ctx) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify("Copy mode requires the interactive TUI.", "warning");
			return;
		}
		const active = host ?? mount(ctx);
		if (!active) {
			ctx.ui.notify("Copy mode could not attach to this session's TUI. Restart pi to reattach it.", "warning");
			return;
		}
		active.enter();
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		mount(ctx);
		removeSelectionListener?.();
		removeSelectionListener = ensureSelectionRegistry().onSelectionCompleted((selection) =>
			host?.selectionCompleted(selection),
		);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		removeSelectionListener?.();
		removeSelectionListener = undefined;
		host?.dispose();
		host = undefined;
		if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET_KEY, undefined);
		unregisterAction();
		unregisterSettings();
		release();
	});
}
