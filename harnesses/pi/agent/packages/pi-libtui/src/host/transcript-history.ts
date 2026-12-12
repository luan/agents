import { InteractiveMode, type SessionEntry, type SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import { tuiTheme } from "../color/theme.ts";
import { textSelected } from "./pi-native-selection.ts";
import {
	type ChunkWindow,
	defaultWindow,
	type HistoryBreaks,
	historyChunks,
	rebaseWindow,
	type TranscriptChunk,
} from "./transcript-epochs.ts";

const PROTOCOL = "pi-libtui/transcript-history/v2" as const;
const KEY = Symbol.for(PROTOCOL);
const OWNER = Symbol.for(`${PROTOCOL}/owner`);
// An installed copy that still renders the full branch owns these methods; never stack on top of it.
const LEGACY = Symbol.for("pi-libtui/transcript-history/v1");
const PROJECTION = Symbol.for("pi-libtui/transcript-projection/v1");
/** Saved entries loaded next to the live transcript while the reader follows new output. */
const DEFAULT_ENTRIES = 60;
/** Page size in displayed entries: the smallest page that ends at a visual break, and the hard cap. */
const CHUNK_LIMITS = { min: 12, max: 120 } as const;
/** Screens of loaded history kept ahead of the viewport before the next page loads. */
const LOAD_SCREENS = 1;
/** Pages further than this many screens from the viewport are released. */
const KEEP_SCREENS = 3;

/** Options for one TUI's display-history lease. */
export interface TranscriptHistoryOptions {
	/** Theme for the load markers; without it they render as plain text. */
	readonly theme?: Theme;
}
interface HistoryBridge {
	readonly protocol: typeof PROTOCOL;
	retain(): () => void;
	acquire(tui: TUI, options?: TranscriptHistoryOptions): () => void;
	hold(tui: TUI): () => void;
}
interface HistoryOwner {
	readonly protocol: typeof PROTOCOL;
	refresh(): void;
}
interface NativeMode {
	ui: TUI;
	sessionManager: Pick<SessionManager, "getBranch" | "buildContextEntries">;
	chatContainer: Container;
}
interface NativeScrollView {
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly isFollowingEnd: boolean;
	scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): void;
	updateLayout(contentHeight: number, viewportHeight: number, requestRender?: () => void): void;
}
/** Scroll view methods that move the viewport on behalf of the reader. */
const SCROLL_METHODS = ["scrollTo", "scrollBy", "scrollToStart", "scrollToEnd"] as const;
interface Projection {
	readonly renderedRows: number | undefined;
	rowOf(component: Component): number | undefined;
	historyBreaks?: HistoryBreaks<SessionEntry>;
}
interface Geometry {
	readonly height: number;
	rowOf(component: Component): number | undefined;
}
// type-boundary: Pi 1.0's private transcript methods and fields, and cross-copy leases; the guards below validate them before use.
type NativeValue = unknown;
function record(value: NativeValue): value is Record<PropertyKey, NativeValue> {
	return value !== null && typeof value === "object";
}
function nativeMode(value: NativeValue): value is NativeMode {
	return (
		record(value) &&
		record(value.ui) &&
		typeof value.ui.requestRender === "function" &&
		record(value.sessionManager) &&
		typeof value.sessionManager.getBranch === "function" &&
		typeof value.sessionManager.buildContextEntries === "function" &&
		record(value.chatContainer) &&
		Array.isArray(value.chatContainer.children) &&
		typeof value.chatContainer.addChild === "function" &&
		record(value.pendingTools) &&
		typeof value.pendingTools.clear === "function"
	);
}
function scrollView(value: NativeValue): value is NativeScrollView {
	return (
		record(value) &&
		typeof value.scrollTop === "number" &&
		typeof value.viewportHeight === "number" &&
		typeof value.isFollowingEnd === "boolean" &&
		typeof value.scrollTo === "function" &&
		typeof value.updateLayout === "function"
	);
}
function projection(value: NativeValue): value is Projection {
	return (
		record(value) &&
		typeof value.rowOf === "function" &&
		(value.renderedRows === undefined || typeof value.renderedRows === "number") &&
		(value.historyBreaks === undefined || typeof value.historyBreaks === "function")
	);
}
function historyBridge(value: NativeValue): value is HistoryBridge {
	return (
		record(value) &&
		value.protocol === PROTOCOL &&
		typeof value.acquire === "function" &&
		typeof value.hold === "function" &&
		typeof value.retain === "function"
	);
}
function historyOwner(value: NativeValue): value is HistoryOwner {
	return record(value) && value.protocol === PROTOCOL && typeof value.refresh === "function";
}

/**
 * Show saved history beyond the model context without loading all of it. Pi keeps rendering the
 * live context; older history loads above it in small pages as the fullscreen viewport approaches
 * them and unloads when the reader returns to new output. Replace when Pi exposes a transcript-history API.
 */
export function installTranscriptHistory(tui: TUI, options?: TranscriptHistoryOptions): () => void {
	return ensureBridge()?.acquire(tui, options) ?? (() => {});
}

/**
 * Keep the loaded pages in place while a feature tracks transcript rows, such as a copy cursor. Pi's own text
 * selection holds them without a lease. Does nothing when no display-history lease is installed.
 */
export function holdTranscriptHistory(tui: TUI): () => void {
	const bridge: NativeValue = Reflect.get(InteractiveMode.prototype, KEY);
	return historyBridge(bridge) ? bridge.hold(tui) : () => {};
}

/** Prepare before Pi restores history on reload; session_start attaches the TUI afterwards. */
export function retainTranscriptHistory(): () => void {
	return ensureBridge()?.retain() ?? (() => {});
}

/** Marks where a loaded page or the live context starts; scroll anchoring measures it without rendering visible rows. */
class PageStart implements Component {
	constructor(private readonly rendered: (width: number) => void) {}
	render(width: number): string[] {
		this.rendered(width);
		return [];
	}
	invalidate(): void {}
}

/** A muted notice for saved history that exists but is not loaded. */
class HistoryMarker implements Component {
	text = "";
	constructor(
		private readonly rendered: (width: number) => void,
		private readonly theme: () => Theme | undefined,
	) {}
	render(width: number): string[] {
		this.rendered(width);
		if (width <= 0 || !this.text) return [];
		const line = truncateToWidth(this.text, width, "…");
		const theme = this.theme();
		return ["", theme ? tuiTheme(theme).fg("text.muted", line) : line];
	}
	invalidate(): void {}
}

interface Page {
	readonly start: PageStart;
	readonly components: readonly Component[];
}

function plural(count: number): string {
	return `${count} ${count === 1 ? "context window" : "context windows"}`;
}

/** The loaded slice of one interactive mode's saved history, kept in front of Pi's live chat. */
class HistoryWindow {
	theme: Theme | undefined;
	private chunks: TranscriptChunk<SessionEntry>[] = [];
	private window: ChunkWindow = { lo: 0, hi: -1 };
	private readonly pages = new Map<string, Page>();
	private owned = new Set<Component>();
	private readonly earlier: HistoryMarker;
	private readonly later: HistoryMarker;
	private readonly live: PageStart;
	/**
	 * A prefix change waiting for the frame that renders it: the anchor's row before the change, and the reader's
	 * scroll position in the old layout. Pi clamps the scroll position when content above shrinks, so the
	 * correction starts from the recorded position rather than the clamped one.
	 */
	private pending: { anchor: Component; row: number; scrollTop: number } | undefined;
	private contentFrame = false;
	private width = 0;
	private fallback: Geometry | undefined;
	/** The projection whose visual breaks grouped the current pages. */
	private grouping: Projection | undefined;
	/** Viewport moves made by the reader or Pi, not by anchoring; each page load waits for a new one. */
	private moves = 0;
	private loadedAtMove = -1;
	private anchoring = false;
	private scroll: { view: NativeScrollView; restore: (() => void)[] } | undefined;

	constructor(
		private readonly mode: NativeMode,
		private readonly renderEntries: (mode: NativeMode, entries: readonly SessionEntry[]) => void,
		private readonly held: () => boolean,
	) {
		const rendered = (width: number) => this.rendered(width);
		this.earlier = new HistoryMarker(rendered, () => this.theme);
		this.later = new HistoryMarker(rendered, () => this.theme);
		this.live = new PageStart(rendered);
	}

	/** Pi rebuilt its chat from the model context; regroup history and restore the loaded prefix. */
	sync(): void {
		this.attachScroll();
		const installed = this.projection();
		this.grouping = installed?.historyBreaks ? installed : undefined;
		const grouping = this.grouping;
		const breaks = grouping?.historyBreaks
			? (entries: readonly SessionEntry[]) => grouping.historyBreaks!(entries)
			: undefined;
		const context = new Set(this.mode.sessionManager.buildContextEntries().map((entry) => entry.id));
		const chunks = historyChunks(this.mode.sessionManager.getBranch(), context, CHUNK_LIMITS, breaks);
		const following = this.scroll?.view.isFollowingEnd ?? true;
		this.window = following
			? defaultWindow(chunks, DEFAULT_ENTRIES)
			: rebaseWindow(this.window, this.chunks, chunks, DEFAULT_ENTRIES);
		this.chunks = chunks;
		this.pending = undefined;
		this.apply();
	}

	dispose(): void {
		this.removePrefix();
		this.pages.clear();
		this.pending = undefined;
		for (const restore of this.scroll?.restore ?? []) restore();
		this.scroll = undefined;
		this.mode.ui.requestRender();
	}

	private rendered(width: number): void {
		this.contentFrame = true;
		this.width = width;
	}

	private attachScroll(): void {
		if (this.scroll) return;
		const view: NativeValue = Reflect.get(this.mode, "transcriptScrollView");
		if (!scrollView(view)) return;
		const restore: (() => void)[] = [];
		const patch = (name: string, after: (target: NativeScrollView, args: readonly NativeValue[]) => void): void => {
			const original: NativeValue = Reflect.get(view, name);
			if (typeof original !== "function") return;
			const own = Object.hasOwn(view, name);
			const patched = function (this: NativeScrollView, ...args: NativeValue[]): NativeValue {
				const result: NativeValue = Reflect.apply(original, this, args);
				after(this, args);
				return result;
			};
			Reflect.set(view, name, patched);
			restore.push(() => {
				if (Reflect.get(view, name) !== patched) return;
				if (own) Reflect.set(view, name, original);
				else Reflect.deleteProperty(view, name);
			});
		};
		patch("updateLayout", (target, [contentHeight]) =>
			this.afterLayout(target, typeof contentHeight === "number" ? contentHeight : 0),
		);
		for (const name of SCROLL_METHODS)
			patch(name, (target) => {
				if (this.anchoring) return;
				this.moves++;
				// Returning to new output outranks holding the rows the reader just left.
				if (target.isFollowingEnd) this.pending = undefined;
				else if (this.pending) this.pending.scrollTop = target.scrollTop;
			});
		this.scroll = { view, restore };
	}

	/** Runs after every fullscreen layout, including scroll-only frames that reuse component output. */
	private afterLayout(view: NativeScrollView, contentHeight: number): void {
		const content = this.contentFrame;
		this.contentFrame = false;
		if (!this.chunks.length) return;
		const installed = this.projection();
		if (installed?.historyBreaks && installed !== this.grouping) {
			// The projection mounted after Pi restored history; regroup pages at its visual breaks.
			this.sync();
			return;
		}
		const geometry = this.geometry(content);
		if (!geometry) return;
		if (this.pending) {
			// The prefix changed above the reader; wait for the frame that renders it, then hold the anchor still.
			if (!content) return;
			const { anchor, row: before, scrollTop } = this.pending;
			const row = geometry.rowOf(anchor);
			const next = scrollTop + (row === undefined ? 0 : row - before);
			this.pending = undefined;
			if (next === view.scrollTop) return;
			this.anchoring = true;
			try {
				view.scrollTo(next, { disableFollow: true });
			} finally {
				this.anchoring = false;
			}
			return;
		}
		// A selection or copy cursor points at rows; changing pages above it would move it to other text.
		if (this.held() || textSelected(this.mode.ui)) return;
		const top = view.scrollTop - (contentHeight - geometry.height);
		const height = Math.max(1, view.viewportHeight);
		const { lo, hi } = this.window;
		const last = this.chunks.length - 1;
		if (view.isFollowingEnd) {
			const home = defaultWindow(this.chunks, DEFAULT_ENTRIES);
			if (hi < last) {
				this.window = home;
				this.apply();
				return;
			}
			// Short history cannot be scrolled; fill the screen so the earlier marker stays reachable.
			if (lo > 0 && top <= 0) {
				this.window = { lo: lo - 1, hi };
				this.apply();
				return;
			}
			// Release pages far above new output; the distance prevents reloading them immediately.
			let next = lo;
			while (next < home.lo) {
				const end = this.startRow(next + 1, geometry);
				if (end === undefined || end > top - KEEP_SCREENS * height) break;
				next++;
			}
			if (next !== lo) {
				this.window = { lo: next, hi };
				this.apply();
			}
			return;
		}
		let { lo: from, hi: to } = this.window;
		// One page per viewport move. Loading holds the visible rows still, so a viewport kept near an edge
		// without new moves stops after one page instead of pulling in the whole history.
		const loading = this.moves !== this.loadedAtMove;
		if (loading && lo > 0 && top <= LOAD_SCREENS * height) from--;
		else if (loading && hi < last) {
			const gap = geometry.rowOf(this.later);
			if (gap !== undefined && gap <= top + (1 + LOAD_SCREENS) * height) to++;
		}
		const loaded = from !== lo || to !== hi;
		// Release measured pages that lie well outside the viewport.
		while (from >= lo && from < to && from < hi) {
			const end = this.startRow(from + 1, geometry);
			if (end === undefined || end > top - KEEP_SCREENS * height) break;
			from++;
		}
		while (to <= hi && to > from) {
			const start = this.startRow(to, geometry);
			if (start === undefined || start < top + (1 + KEEP_SCREENS) * height) break;
			to--;
		}
		if (from === lo && to === hi) return;
		if (loaded) this.loadedAtMove = this.moves;
		const gap = hi < last ? geometry.rowOf(this.later) : undefined;
		this.move({ lo: from, hi: to }, geometry, view.scrollTop, gap !== undefined && gap < top);
	}

	private move(target: ChunkWindow, geometry: Geometry, scrollTop: number, readingLive: boolean): void {
		const previous = this.window;
		// Anchor the first page that stays loaded, so changes above it do not move what the reader sees.
		// Below the gap the reader sees the live context, and later pages load above it.
		const first = Math.max(target.lo, previous.lo);
		const page = first <= Math.min(target.hi, previous.hi) ? this.loadedPage(first)?.start : undefined;
		const anchor = readingLive ? this.live : page;
		const row = anchor ? geometry.rowOf(anchor) : undefined;
		this.window = target;
		this.apply();
		if (anchor && row !== undefined) this.pending = { anchor, row, scrollTop };
	}

	private startRow(index: number, geometry: Geometry): number | undefined {
		const page = this.loadedPage(index);
		return page ? geometry.rowOf(page.start) : undefined;
	}

	private loadedPage(index: number): Page | undefined {
		const chunk = this.chunks[index];
		return chunk ? this.pages.get(chunk.key) : undefined;
	}

	private projection(): Projection | undefined {
		const roots: NativeValue = Reflect.get(this.mode.ui, "children");
		const document: NativeValue = Array.isArray(roots) ? roots[0] : undefined;
		const installed: NativeValue = record(document) ? Reflect.get(document, PROJECTION) : undefined;
		return projection(installed) ? installed : undefined;
	}

	private geometry(content: boolean): Geometry | undefined {
		const installed = this.projection();
		if (installed) {
			const height = installed.renderedRows;
			return height === undefined ? undefined : { height, rowOf: (component) => installed.rowOf(component) };
		}
		// Without a projection, Pi's chat container renders its children in order.
		if (content || !this.fallback) {
			if (this.width <= 0) return undefined;
			const rows = new Map<Component, number>();
			let height = 0;
			for (const child of this.mode.chatContainer.children) {
				rows.set(child, height);
				height += child.render(this.width).length;
			}
			this.fallback = { height, rowOf: (component) => rows.get(component) };
		}
		return this.fallback;
	}

	private apply(): void {
		const { lo, hi } = this.window;
		const last = this.chunks.length - 1;
		const prefix: Component[] = [];
		const retained = new Set<string>();
		// Only the fullscreen viewport loads on scroll; regular scrollback shows the default window.
		const scrolls = this.mode.ui.mode === "fullscreen";
		if (lo > 0) {
			const chunk = this.chunks[lo]!;
			const windows = chunk.epoch + (chunk.first ? 0 : 1);
			this.earlier.text = `▲ Earlier history · ${plural(windows)}${scrolls ? " · scroll up to load" : ""}`;
			prefix.push(this.earlier);
		}
		for (let index = lo; index <= hi; index++) {
			const chunk = this.chunks[index]!;
			const page = this.pages.get(chunk.key) ?? this.build(chunk);
			this.pages.set(chunk.key, page);
			retained.add(chunk.key);
			prefix.push(page.start, ...page.components);
		}
		if (hi < last) {
			const chunk = this.chunks[hi]!;
			const next = this.chunks[hi + 1]!;
			const windows = this.chunks[last]!.epoch - chunk.epoch + (next.epoch === chunk.epoch ? 1 : 0);
			this.later.text = `▼ Later history · ${plural(windows)}${scrolls ? " · scroll down to load" : ""}`;
			prefix.push(this.later);
		}
		if (prefix.length) prefix.push(this.live);
		for (const key of [...this.pages.keys()]) if (!retained.has(key)) this.pages.delete(key);
		this.removePrefix();
		const children = this.mode.chatContainer.children;
		children.splice(0, 0, ...prefix);
		this.owned = new Set(prefix);
		this.fallback = undefined;
		this.mode.ui.requestRender();
	}

	private removePrefix(): void {
		if (!this.owned.size) return;
		const children = this.mode.chatContainer.children;
		let write = 0;
		for (const child of children) if (!this.owned.has(child)) children[write++] = child;
		children.length = write;
		this.owned = new Set();
	}

	/** Render one page with Pi's own entry renderer into a detached container. */
	private build(chunk: TranscriptChunk<SessionEntry>): Page {
		const mode = this.mode;
		const scratch = new Container();
		const chat = mode.chatContainer;
		const pendingTools: NativeValue = Reflect.get(mode, "pendingTools");
		const cacheWarmingNotice: NativeValue = Reflect.get(mode, "cacheWarmingNotice");
		// Pi's renderer resets live tool tracking and coalescing state; history must not disturb the live turn.
		Reflect.set(mode, "pendingTools", new Map());
		Reflect.set(mode, "chatContainer", scratch);
		try {
			this.renderEntries(mode, chunk.entries);
		} finally {
			Reflect.set(mode, "chatContainer", chat);
			Reflect.set(mode, "pendingTools", pendingTools);
			Reflect.set(mode, "cacheWarmingNotice", cacheWarmingNotice);
		}
		return { start: new PageStart((width) => this.rendered(width)), components: [...scratch.children] };
	}
}

function ensureBridge(): HistoryBridge | undefined {
	const prototype = InteractiveMode.prototype;
	const existing: NativeValue = Reflect.get(prototype, KEY);
	if (historyBridge(existing)) return existing;
	if (Reflect.get(prototype, LEGACY) !== undefined) return undefined;
	const render: NativeValue = Reflect.get(prototype, "renderSessionEntries");
	if (typeof render !== "function") return undefined;
	const hosts = new WeakMap<TUI, { count: number; options: TranscriptHistoryOptions | undefined }>();
	const windows = new WeakMap<TUI, HistoryWindow>();
	const holds = new WeakMap<TUI, number>();
	let leases = 0;
	const renderEntries = (mode: NativeMode, entries: readonly SessionEntry[]): void => {
		Reflect.apply(render, mode, [entries]);
	};
	const wrappedRender = function (this: object, ...args: NativeValue[]): void {
		const refresh: NativeValue = Reflect.get(this, "rebuildChatFromMessages");
		if (nativeMode(this) && typeof refresh === "function" && !historyOwner(Reflect.get(this.ui, OWNER))) {
			// Keep the owner for this TUI's lifetime: /resume and /reload render before session_start.
			const owner: HistoryOwner = { protocol: PROTOCOL, refresh: () => Reflect.apply(refresh, this, []) };
			Reflect.set(this.ui, OWNER, owner);
		}
		// Pi renders the model context; every chat rebuild ends here, so the history prefix is restored after it.
		Reflect.apply(render, this, args);
		if (!nativeMode(this)) return;
		const host = hosts.get(this.ui);
		if (!host) return;
		let window = windows.get(this.ui);
		if (!window) {
			const { ui } = this;
			window = new HistoryWindow(this, renderEntries, () => (holds.get(ui) ?? 0) > 0);
			windows.set(this.ui, window);
		}
		window.theme = host.options?.theme;
		window.sync();
	};
	const bridge: HistoryBridge = {
		protocol: PROTOCOL,
		retain() {
			leases++;
			let active = true;
			return () => {
				if (!active) return;
				active = false;
				if (--leases) return;
				if (Reflect.get(prototype, "renderSessionEntries") === wrappedRender)
					Reflect.set(prototype, "renderSessionEntries", render);
				if (Reflect.get(prototype, KEY) === bridge) Reflect.deleteProperty(prototype, KEY);
			};
		},
		hold(host) {
			holds.set(host, (holds.get(host) ?? 0) + 1);
			let active = true;
			return () => {
				if (!active) return;
				active = false;
				holds.set(host, (holds.get(host) ?? 1) - 1);
				// The next layout resumes paging.
				host.requestRender();
			};
		},
		acquire(host, options) {
			const previous = hosts.get(host);
			hosts.set(host, { count: (previous?.count ?? 0) + 1, options: options ?? previous?.options });
			const release = bridge.retain();
			const owner: NativeValue = Reflect.get(host, OWNER);
			if (!previous && historyOwner(owner)) owner.refresh();
			let active = true;
			return () => {
				if (!active) return;
				active = false;
				const current = hosts.get(host);
				const remaining = (current?.count ?? 1) - 1;
				if (current && remaining) hosts.set(host, { ...current, count: remaining });
				else {
					hosts.delete(host);
					windows.get(host)?.dispose();
					windows.delete(host);
				}
				release();
			};
		},
	};
	Reflect.set(prototype, "renderSessionEntries", wrappedRender);
	Object.defineProperty(prototype, KEY, { configurable: true, value: bridge });
	return bridge;
}
