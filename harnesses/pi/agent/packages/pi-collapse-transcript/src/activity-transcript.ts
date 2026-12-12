import type { SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Spacer, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	ComponentStack,
	type MotionMount,
	sanitizeTuiFieldPreview,
	sharedMotionScheduler,
	tuiTheme,
} from "@luan.sh/pi-libtui";
import { ToolActivity, type TranscriptEntry } from "@luan.sh/pi-libtui/tool";
import { ActivityTimings, formatActivityDuration } from "./activity-timing.ts";
import { CompactionSection } from "./compaction-section.ts";
import { activityBreaks } from "./history-breaks.ts";

type ActivityEntry = Extract<TranscriptEntry, { kind: "thinking" | "tool" }>;

/** Use a provider's latest heading or paragraph; do not invent a reasoning summary. */
export function activitySummary(entry: ActivityEntry): string {
	if (entry.kind === "tool") return sanitizeTuiFieldPreview(entry.summary.replace(/^[^\p{L}\p{N}$]+/u, ""), 240);
	const tail = entry.summary.slice(-8_000);
	const headings = [...tail.matchAll(/(?:^|\n)\s*(?:\*\*([^\n]+?)\*\*|#{1,6}\s+([^\n]+))/gu)];
	const heading = headings.at(-1);
	const paragraph = tail
		.trim()
		.split(/\n\s*\n/u)
		.at(-1)
		?.split("\n")[0];
	return sanitizeTuiFieldPreview(heading?.[1] ?? heading?.[2] ?? paragraph ?? "Thinking", 240);
}

class ActivitySection extends ComponentStack {
	private readonly body = new ComponentStack();
	private readonly preview = new Spacer(0);
	private readonly activity: ToolActivity;
	private entries: readonly ActivityEntry[] = [];
	private clock: MotionMount | undefined;
	private summary = "";
	private running = false;

	constructor(
		private readonly theme: Theme,
		private readonly requestRender: () => void,
		private readonly timings: ActivityTimings,
		private readonly now: () => number,
		revealRunningGroup: () => void,
	) {
		super();
		this.activity = new ToolActivity({
			theme,
			requestRender,
			followRunningTail: true,
			onExpand: () => {
				if (this.running) revealRunningGroup();
			},
			action: { render: (width) => this.renderHeader(width), invalidate() {} },
			view: { action: { verb: "Working", status: "running" } },
		});
		this.setChildren([new Spacer(1), this.activity]);
	}

	update(entries: readonly ActivityEntry[], active: boolean): void {
		const running = active || entries.some((entry) => entry.running);
		if (
			running === this.running &&
			entries.length === this.entries.length &&
			entries.every((entry, index) => entry === this.entries[index])
		)
			return;
		this.entries = entries;
		this.body.setChildren(entries.map((entry) => entry.component));
		// Keep the model's intent visible while tools run and after they finish.
		const latest =
			entries.filter((entry) => entry.kind === "thinking" && entry.summary.trim()).at(-1) ?? entries.at(-1)!;
		this.summary = activitySummary(latest);
		this.running = running;
		if (running && !this.clock)
			this.clock = sharedMotionScheduler.mount({ requestRender: this.requestRender }, { cadenceMs: 1_000 });
		else if (!running) {
			this.clock?.dispose();
			this.clock = undefined;
		}
		this.activity.update({
			action: {
				verb: this.summary,
				// A failed tool is not a failed request; native request errors remain separate entries.
				status: running ? "running" : "succeeded",
				marker: false,
			},
			running,
			payload: { kind: "component", preview: this.preview, full: this.body },
		});
	}

	render(width: number): string[] {
		const rows = super.render(width);
		// Extend the underline through the empty columns, not just the disclosure text.
		if (rows[1]) {
			const colors = tuiTheme(this.theme);
			const padding = " ".repeat(Math.max(0, Math.floor(width) - visibleWidth(rows[1])));
			// The chevron closes its foreground; paint the remaining columns explicitly.
			const row = rows[1] + colors.fg("text.muted", padding);
			// Pi exposes only solid underlines; select dotted SGR styling at this terminal boundary.
			const underlined = this.theme.underline(row).replaceAll("\x1b[4m", "\x1b[4:4m");
			rows[1] = colors.fg("text.muted", underlined);
		}
		return rows;
	}

	private renderHeader(width: number): string[] {
		if (width <= 0) return [];
		const elapsed = this.timings.elapsed(this.entries, this.now(), this.running);
		const duration = elapsed === undefined ? "" : ` for ${formatActivityDuration(elapsed)}`;
		const label = `  ${this.running ? "Working" : "Worked"}${duration} · ${this.theme.italic(this.summary)}`;
		const steps = `${this.entries.length} ${this.entries.length === 1 ? "step" : "steps"}`;
		return [truncateToWidth(`${label} · ${steps}`, width, "…")];
	}

	dispose(): void {
		this.clock?.dispose();
		this.activity.dispose();
	}
}

/** Fold consecutive tools/thinking, leaving assistant text and every other message in place. */
export class ActivityTranscript extends ComponentStack {
	private readonly sections = new Map<object, ActivitySection>();
	private readonly compactions = new Map<object, CompactionSection>();
	private completedBeforeTurn: Set<object> | undefined;

	constructor(
		private readonly entries: () => readonly TranscriptEntry[],
		private readonly theme: Theme,
		private readonly requestRender: () => void,
		private readonly timings = new ActivityTimings(),
		private readonly now: () => number = Date.now,
		private readonly revealRunningGroup: () => void = () => {},
	) {
		super();
	}

	/** History pages start only where a fold already ends, so loading one never splits a fold. */
	historyBreaks(entries: readonly SessionEntry[]): readonly boolean[] {
		return activityBreaks(entries);
	}

	beginTurn(): void {
		// Retries and automatic continuations belong to the same activity group.
		this.completedBeforeTurn ??= new Set(this.entries().map((entry) => entry.key));
		this.requestRender();
	}

	finishTurn(): void {
		this.completedBeforeTurn = undefined;
		this.requestRender();
	}

	render(width: number): string[] {
		const children: Component[] = [];
		const retained = new Set<object>();
		let pending: ActivityEntry[] = [];
		const flush = (active = false) => {
			if (!pending.length) return;
			const key = pending[0]!.key;
			let section = this.sections.get(key);
			if (!section) {
				section = new ActivitySection(this.theme, this.requestRender, this.timings, this.now, this.revealRunningGroup);
				this.sections.set(key, section);
			}
			section.update(pending, active);
			children.push(section);
			retained.add(key);
			pending = [];
		};
		for (const entry of this.entries()) {
			if (entry.kind === "thinking" || entry.kind === "tool") pending.push(entry);
			else {
				flush();
				if (entry.kind === "compaction") {
					let section = this.compactions.get(entry.key);
					if (!section) {
						section = new CompactionSection(entry, this.theme, this.requestRender);
						this.compactions.set(entry.key, section);
					}
					retained.add(entry.key);
					children.push(section);
				} else children.push(entry.component);
			}
		}
		const beforeTurn = this.completedBeforeTurn;
		flush(beforeTurn !== undefined && pending.some((entry) => !beforeTurn.has(entry.key)));
		for (const [key, section] of this.sections) {
			if (retained.has(key)) continue;
			section.dispose();
			this.sections.delete(key);
		}
		for (const [key, section] of this.compactions) {
			if (retained.has(key)) continue;
			section.dispose();
			this.compactions.delete(key);
		}
		this.setChildren(children);
		return super.render(width);
	}

	dispose(): void {
		for (const section of this.sections.values()) section.dispose();
		this.sections.clear();
		for (const section of this.compactions.values()) section.dispose();
		this.compactions.clear();
	}
}
