import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	DefaultResourceLoader,
	InteractiveMode,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type Component, ProcessTerminal, type TuiAltScreen } from "@earendil-works/pi-tui";
import { holdTranscriptHistory } from "@luan.sh/pi-libtui/tool";
import transcriptExtension from "../src/extension.ts";

const COLUMNS = 100;
const ROWS = 40;
const EPOCHS = 12;
const STEPS = 24;

class CapturedTerminal extends ProcessTerminal {
	private input: ((data: string) => void) | undefined;
	constructor(private readonly height: number) {
		super();
	}
	get columns() {
		return COLUMNS;
	}
	get rows() {
		return this.height;
	}
	start(onInput: (data: string) => void): void {
		this.input = onInput;
	}
	stop(): void {
		this.input = undefined;
	}
	send(data: string): void {
		this.input?.(data);
	}
	write(data: string): void {
		if (data.includes("\x1b[c")) queueMicrotask(() => this.input?.("\x1b[?1;2c"));
	}
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-responses",
		provider: "history-fixture",
		model: "fixture",
		content,
		stopReason,
		timestamp: 0,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost },
	};
}

/**
 * Each epoch is an autonomous turn: one request, many tool steps folded by the transcript, prose every
 * fourth step, and a final answer taller than the viewport. Pages hold a few steps, not whole epochs.
 */
function seed(manager: SessionManager, epochs = EPOCHS, steps = STEPS, proseLines = 1): void {
	for (let epoch = 0; epoch <= epochs; epoch++) {
		if (epoch > 0) manager.appendCompaction(`SUMMARY ${epoch}`, null, 1_000 * epoch);
		manager.appendMessage({ role: "user", content: `REQUEST ${epoch}`, timestamp: epoch });
		for (let step = 0; step < steps; step++) {
			const id = `call-${epoch}-${step}`;
			const lead =
				step % 4 === 3
					? {
							type: "text" as const,
							text: Array.from({ length: proseLines }, (_, line) => `PROSE ${epoch}.${step}.${line}`).join("\n\n"),
						}
					: { type: "thinking" as const, thinking: `thinking ${epoch}.${step}` };
			manager.appendMessage(
				assistant([lead, { type: "toolCall", id, name: "read", arguments: { path: `f-${epoch}-${step}.ts` } }]),
			);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text", text: `result ${epoch}.${step}` }],
				isError: false,
				timestamp: epoch,
			});
		}
		const lines = Array.from({ length: 30 }, (_, line) => `epoch ${epoch} line ${line}`);
		manager.appendMessage(assistant([{ type: "text", text: `ANSWER ${epoch}\n\n${lines.join("\n\n")}` }], "stop"));
	}
}

async function open(root: string, manager: SessionManager, rows = ROWS) {
	let captured: TuiAltScreen | undefined;
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(root, "models.json"),
		refreshOnCreate: false,
	});
	const settingsManager = SettingsManager.inMemory({
		quietStartup: true,
		showCacheMissNotices: false,
		compaction: { enabled: false },
		retry: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noThemes: true,
		noContextFiles: true,
		noPromptTemplates: true,
		extensionFactories: [
			transcriptExtension,
			(pi) => {
				pi.on("session_start", (_event, ctx) =>
					ctx.ui.setWidget("capture", (tui) => {
						captured = tui as TuiAltScreen;
						return { render: () => [], invalidate() {} };
					}),
				);
			},
		],
	});
	await resourceLoader.reload();
	const services = { cwd: root, agentDir: root, modelRuntime, settingsManager, resourceLoader, diagnostics: [] };
	const runtime = await createAgentSessionRuntime(
		async ({ sessionManager }) => ({
			...(await createAgentSessionFromServices({ services, sessionManager })),
			services,
			diagnostics: [],
		}),
		{ cwd: root, agentDir: root, sessionManager: manager },
	);
	const mode = new InteractiveMode(runtime, {
		terminal: new CapturedTerminal(rows),
		tuiMode: "fullscreen",
		initialThemeSetting: "dark",
	});
	await mode.init();
	if (!captured) throw new Error("Expected the fullscreen TUI");
	const tui = captured;
	const chat: { children: Component[] } = Reflect.get(mode, "chatContainer");
	const frame = () => tui.renderNow();
	/** Every transcript line that is currently loaded. */
	const loaded = () => Bun.stripANSI(tui.children[0]?.render(COLUMNS).join("\n") ?? "");
	/** The rows painted in the terminal. */
	const screen = (): string[] => {
		const layout: { lines?: string[] } | undefined = Reflect.get(tui, "currentLayout");
		return (layout?.lines ?? []).map((line) => Bun.stripANSI(line).trimEnd());
	};
	/** Loaded history pages, each starting at a zero-height sentinel in Pi's chat container. */
	const pages = () => chat.children.filter((child) => child.constructor.name === "PageStart").length;
	/** The first loaded history component; it changes when an earlier page loads. */
	const head = () => chat.children[chat.children.findIndex((child) => child.constructor.name === "PageStart") + 1];
	return { runtime, mode, tui, chat, frame, loaded, screen, pages, head };
}

async function withSession(
	seedSession: (manager: SessionManager) => void,
	run: (session: Awaited<ReturnType<typeof open>>) => void | Promise<void>,
	rows = ROWS,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "pi-history-window-"));
	const manager = SessionManager.create(root, join(root, "sessions"));
	seedSession(manager);
	const session = await open(root, manager, rows);
	try {
		await run(session);
	} finally {
		session.mode.stop();
		await session.runtime.dispose();
		await rm(root, { recursive: true, force: true });
	}
}

const requestsIn = (text: string) => (text.match(/^\s*REQUEST \d+/gmu) ?? []).length;

test("fullscreen history loads small pages around the viewport instead of whole compaction epochs", async () => {
	await withSession(seed, ({ tui, frame, loaded, screen, head, mode }) => {
		frame();
		frame();
		// The live context and a few pages of the newest saved epoch are loaded; older epochs are not.
		let text = loaded();
		expect(text).toContain(`ANSWER ${EPOCHS}`);
		expect(text).toContain(`ANSWER ${EPOCHS - 1}`);
		expect(text).not.toContain(`REQUEST ${EPOCHS - 3}`);
		expect(text).not.toContain(`ANSWER ${EPOCHS - 4}`);
		expect(text).toMatch(/▲ Earlier history · \d+ context windows · scroll up to load/u);
		expect(text).not.toContain("▼");

		// Reaching the top loads one earlier page and keeps the visible rows in place.
		const pendingTools: object = Reflect.get(mode, "pendingTools");
		const before = head();
		tui.scrollToTop();
		frame();
		// Compare rows without the scrollbar column, whose thumb moves when content loads above.
		const rows = () =>
			screen()
				.slice(3, 15)
				.map((line) => line.slice(0, COLUMNS - 2));
		const visible = rows();
		frame();
		expect(head()).not.toBe(before);
		expect(rows()).toEqual(visible);
		// Rendering a page through Pi's renderer leaves live tool tracking alone.
		expect(Reflect.get(mode, "pendingTools")).toBe(pendingTools);

		// Keep reading upwards until the first saved epoch is on screen.
		for (let step = 0; step < 40 * EPOCHS && !screen().some((line) => line.includes("REQUEST 0")); step++) {
			tui.scrollToTop();
			frame();
			frame();
		}
		expect(screen().some((line) => line.includes("REQUEST 0"))).toBe(true);
		text = loaded();
		expect(text).not.toContain("▲");
		// Pages far below the reader were released, leaving a marker for them.
		expect(text).not.toContain(`ANSWER ${EPOCHS - 1}`);
		expect(text).toMatch(/▼ Later history · \d+ context windows? · scroll down to load/u);
		expect(requestsIn(text)).toBeLessThanOrEqual(3);
		// The live context remains below the loaded history.
		expect(text).toContain(`ANSWER ${EPOCHS}`);

		// Returning to new output restores the default window.
		tui.scrollToBottom();
		frame();
		frame();
		text = loaded();
		expect(text).not.toContain("REQUEST 0");
		expect(text).not.toContain("▼");
		expect(text).toContain(`ANSWER ${EPOCHS - 1}`);
	});
});

test("a viewport held at the top loads one page per move instead of the whole history", async () => {
	await withSession(seed, ({ tui, frame, head }) => {
		frame();
		frame();
		const heads = new Set([head()]);
		tui.scrollToTop();
		// Without further moves, later frames only hold the anchor; they never load another page.
		for (let step = 0; step < 50; step++) {
			frame();
			heads.add(head());
		}
		expect(heads.size).toBe(2);
		tui.scrollToTop();
		for (let step = 0; step < 50; step++) {
			frame();
			heads.add(head());
		}
		expect(heads.size).toBe(3);
	});
});

test("history pages start only where an activity fold already ends", async () => {
	await withSession(seed, ({ tui, frame, chat }) => {
		frame();
		for (let step = 0; step < 20; step++) {
			tui.scrollToTop();
			frame();
			frame();
		}
		const starts = chat.children.flatMap((child, index) =>
			child.constructor.name === "PageStart" ? [chat.children[index + 1]] : [],
		);
		expect(starts.length).toBeGreaterThan(3);
		for (const next of starts) {
			// A page never opens with a tool call, or with an assistant message whose thinking would extend a fold.
			expect(next?.constructor.name).not.toBe("ToolExecutionComponent");
			if (next instanceof AssistantMessageComponent) {
				const message: AssistantMessage = Reflect.get(next, "lastMessage");
				expect(message.content.find((part) => part.type !== "toolCall")?.type).toBe("text");
			}
		}
	});
});

test("scrolling down through released pages loads them back in order", async () => {
	await withSession(seed, ({ tui, frame, loaded, screen }) => {
		frame();
		for (let step = 0; step < 40 * EPOCHS && !screen().some((line) => line.includes("REQUEST 0")); step++) {
			tui.scrollToTop();
			frame();
			frame();
		}
		expect(loaded()).toContain("▼");
		const seen = new Set<number>();
		const firstOnScreen: number[] = [];
		const record = () => {
			let first: number | undefined;
			for (const line of screen()) {
				const match = /^\s*(?:REQUEST|epoch) (\d+)\b/u.exec(line);
				if (!match) continue;
				first ??= Number(match[1]);
				if (line.trimStart().startsWith("REQUEST")) seen.add(Number(match[1]));
			}
			if (first !== undefined) firstOnScreen.push(first);
		};
		record();
		for (let step = 0; step < 80 * EPOCHS && !tui.isFollowingOutput; step++) {
			tui.scrollBy(ROWS / 2);
			frame();
			frame();
			record();
		}
		expect(tui.isFollowingOutput).toBe(true);
		expect(loaded()).not.toContain("▼");
		// Releasing pages above the reader never moves the view backwards.
		expect(firstOnScreen).toEqual([...firstOnScreen].sort((a, b) => a - b));
		// Every saved epoch was shown on the way down.
		for (let epoch = 0; epoch < EPOCHS; epoch++) expect(seen.has(epoch)).toBe(true);
	});
});

test("jumping past unloaded history into the live context keeps the visible rows still", async () => {
	await withSession(seed, ({ tui, frame, loaded, screen }) => {
		frame();
		for (let step = 0; step < 40 * EPOCHS && !screen().some((line) => line.includes("REQUEST 0")); step++) {
			tui.scrollToTop();
			frame();
			frame();
		}
		expect(loaded()).toContain("▼");
		const rows = contentRows(tui).length;
		// Drag the scrollbar over the gap, stopping a few rows above the end of the live answer.
		tui.scrollBy(rows - ROWS - 10 - tui.viewportTop);
		const answer = () => screen().flatMap((line) => line.match(new RegExp(`epoch ${EPOCHS} line \\d+`, "u")) ?? []);
		frame();
		const visible = answer();
		expect(visible.length).toBeGreaterThan(10);
		for (let step = 0; step < 5; step++) frame();
		// A later page loaded above the reader.
		expect(contentRows(tui).length).not.toBe(rows);
		expect(answer()).toEqual(visible);
		expect(tui.isFollowingOutput).toBe(false);
	});
});

test("releasing a tall page above the reader near the end of the transcript keeps the visible rows still", async () => {
	await withSession(
		(manager) => {
			// A tall page, then a page of about four screens, then a short live context. Releasing the tall
			// page while reading the second shrinks the transcript below the current scroll position.
			const answer = (label: string, lines: number) =>
				assistant(
					[{ type: "text", text: Array.from({ length: lines }, (_, line) => `${label} ${line}`).join("\n\n") }],
					"stop",
				);
			manager.appendMessage({ role: "user", content: "REQUEST TALL", timestamp: 0 });
			manager.appendMessage(answer("tall", 150));
			manager.appendCompaction("SUMMARY 1", null, 1_000);
			manager.appendMessage({ role: "user", content: "REQUEST NEXT", timestamp: 1 });
			manager.appendMessage(answer("next", 75));
			manager.appendCompaction("SUMMARY 2", null, 2_000);
			manager.appendMessage({ role: "user", content: "REQUEST LIVE", timestamp: 2 });
			manager.appendMessage(answer("live", 2));
		},
		({ tui, frame, screen, chat }) => {
			frame();
			const marker = () =>
				chat.children.some(
					(child) => child.constructor.name === "HistoryMarker" && /▲/u.test(String(Reflect.get(child, "text"))),
				);
			for (let step = 0; step < 400 && (tui.viewportTop > 0 || marker()); step++) {
				tui.scrollToTop();
				frame();
				frame();
			}
			expect(marker()).toBe(false);
			// Rows without the scrollbar column and the bottom rows, where the scroll-to-end hint is drawn.
			const body = () =>
				screen()
					.slice(0, ROWS - 8)
					.map((line) => line.slice(0, COLUMNS - 2));
			let previous = body();
			let steps = 0;
			for (; steps < 5000 && !tui.isFollowingOutput; steps++) {
				tui.scrollBy(2);
				frame();
				frame();
				const current = body();
				if (!tui.isFollowingOutput) expect(current.slice(0, -2)).toEqual(previous.slice(2));
				previous = current;
			}
			expect(tui.isFollowingOutput).toBe(true);
			expect(steps).toBeGreaterThan(100);
		},
	);
});

test("a session with many compactions builds components only for the loaded pages", async () => {
	await withSession(
		(manager) => seed(manager, 150, 8),
		({ frame, chat, loaded }) => {
			frame();
			// The live context and the newest pages, not thousands of components for 150 epochs.
			expect(chat.children.length).toBeLessThan(300);
			expect(loaded()).toMatch(/▲ Earlier history · 14\d context windows/u);
			expect(loaded()).not.toMatch(/REQUEST 0\b/u);
		},
	);
});

test("short saved history fills the screen so earlier pages stay reachable without scrolling", async () => {
	await withSession(
		(manager) => {
			for (let epoch = 0; epoch <= 120; epoch++) {
				if (epoch > 0) manager.appendCompaction(`SUMMARY ${epoch}`, null, epoch);
				manager.appendMessage({ role: "user", content: `TINY ${epoch}`, timestamp: epoch });
			}
		},
		({ frame, loaded, tui }) => {
			for (let step = 0; step < 200; step++) frame();
			const text = loaded();
			// More than the default window is loaded, and loading stopped once the screen was full.
			expect(text).toContain("TINY 80");
			expect(text).not.toMatch(/TINY 0\b/u);
			expect(tui.isFollowingOutput).toBe(true);
		},
		300,
	);
});

/** Every loaded transcript row, as Pi measures selection points. */
const contentRows = (tui: TuiAltScreen) =>
	(tui.children[0]?.render(COLUMNS) ?? []).map((line) => Bun.stripANSI(line).trimEnd());

test.each(["selection", "hold"] as const)("pages stay put while a %s tracks transcript rows", async (kind) => {
	await withSession(seed, ({ tui, frame }) => {
		frame();
		frame();
		const mouse = (button: number, row: number, end: "M" | "m") => {
			if (tui.terminal instanceof CapturedTerminal) tui.terminal.send(`\x1b[<${button};5;${row}${end}`);
		};
		let release = () => {};
		if (kind === "hold") release = holdTranscriptHistory(tui);
		else {
			mouse(0, 10, "M");
			mouse(32, 14, "M");
			expect(Reflect.get(tui, "selectionPressActive")).toBe(true);
		}
		const before = contentRows(tui);
		for (let step = 0; step < 30; step++) {
			tui.scrollBy(-ROWS);
			frame();
			frame();
		}
		expect(contentRows(tui)).toEqual(before);
		if (kind === "hold") release();
		else {
			mouse(0, 14, "m");
			tui.resetTextSelection();
		}
		tui.scrollToTop();
		frame();
		frame();
		expect(contentRows(tui)).not.toEqual(before);
	});
});

test("returning to new output right after a page loads keeps following it", async () => {
	await withSession(seed, ({ tui, frame, head }) => {
		frame();
		frame();
		const before = head();
		tui.scrollToTop();
		frame();
		expect(head()).not.toBe(before);
		// The frame that would hold the old rows still has not rendered yet.
		tui.scrollToBottom();
		frame();
		frame();
		expect(tui.isFollowingOutput).toBe(true);
	});
});

test("a session's first compaction keeps the rows a scrolled-up reader is looking at", async () => {
	await withSession(
		(manager) => seed(manager, 0, 200),
		({ runtime, mode, tui, frame, screen, loaded }) => {
			frame();
			tui.scrollToTop();
			tui.scrollBy(60);
			frame();
			frame();
			const prose = () => screen().flatMap((line) => line.match(/PROSE 0\.\d+\.0/u) ?? []);
			const before = prose();
			expect(before.length).toBeGreaterThan(3);
			const manager = runtime.session.sessionManager;
			manager.appendCompaction("SUMMARY 1", null, 1_000);
			Reflect.get(mode, "chatContainer").clear();
			Reflect.get(mode, "renderSessionEntries").call(mode, manager.buildContextEntries());
			for (let step = 0; step < 5; step++) frame();
			expect(prose()).toEqual(before);
			expect(loaded()).toContain("REQUEST 0");
		},
	);
});
