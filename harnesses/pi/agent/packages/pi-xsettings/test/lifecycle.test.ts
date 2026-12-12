import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import xsettings from "../src/extension.ts";
import { ensureXSettingsRegistry } from "../src/protocol/settings.ts";

const reasons: SessionShutdownEvent["reason"][] = ["quit", "reload", "new", "resume", "fork"];

test.each(reasons)("disposes the settings host on RPC session shutdown (%s)", async (reason) => {
	const directory = await mkdtemp(join(tmpdir(), "pi-xsettings-lifecycle-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = directory;
	let session: AgentSession | undefined;
	let stopped = false;
	try {
		const models = await ModelRuntime.create({
			authPath: join(directory, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(directory, "models.json"),
			refreshOnCreate: false,
		});
		const settingsManager = SettingsManager.create(directory, directory, { projectTrusted: false });
		const resourceLoader = new DefaultResourceLoader({
			cwd: directory,
			agentDir: directory,
			settingsManager,
			noSkills: true,
			noThemes: true,
			noContextFiles: true,
			noPromptTemplates: true,
			extensionFactories: [xsettings],
		});
		await resourceLoader.reload();
		({ session } = await createAgentSession({
			cwd: directory,
			agentDir: directory,
			settingsManager,
			modelRuntime: models,
			resourceLoader,
			sessionManager: SessionManager.inMemory(directory),
		}));
		const errors: string[] = [];
		await session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error.error) });
		expect(ensureXSettingsRegistry().registrations["pi-xsettings"]).toBeDefined();
		await session.extensionRunner?.emit({ type: "session_shutdown", reason });
		stopped = true;
		session.dispose();
		expect(ensureXSettingsRegistry().registrations["pi-xsettings"]).toBeUndefined();
		expect(ensureXSettingsRegistry().registrations["pi-libtui"]).toBeUndefined();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(errors).toEqual([]);
	} finally {
		if (!stopped) await session?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session?.dispose();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(directory, { recursive: true, force: true });
	}
});

test("a settings error after the session is disposed without a shutdown event does not escape", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-xsettings-lifecycle-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = directory;
	const handlers = new Map<string, (event: object, ctx: ExtensionContext) => Promise<void>>();
	let stale = false;
	const reported = Promise.withResolvers<void>();
	// type-boundary: The harness implements only the ExtensionAPI and context members xsettings uses in RPC mode.
	type HarnessBoundary = unknown;
	const api: HarnessBoundary = {
		on(name: string, handler: (event: object, ctx: ExtensionContext) => Promise<void>) {
			handlers.set(name, handler);
			return () => {};
		},
		registerCommand() {},
		registerShortcut() {},
		getSettings: () => ({}),
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools() {},
	};
	const context: HarnessBoundary = {
		mode: "rpc",
		get hasUI() {
			if (!stale) return true;
			reported.resolve();
			throw new Error("This extension ctx is stale after session replacement or reload.");
		},
		ui: { notify() {} },
		sessionManager: { getSessionId: () => "session", getBranch: () => [] },
	};
	const unhandled: Error[] = [];
	const onUnhandled = (error: Error) => unhandled.push(error);
	process.on("unhandledRejection", onUnhandled);
	try {
		xsettings(api as ExtensionAPI);
		await handlers.get("session_start")?.({}, context as ExtensionContext);
		stale = true;
		await writeFile(join(directory, "settings.json"), "not json");
		await reported.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await rm(join(directory, "settings.json"), { force: true });
		await handlers.get("session_shutdown")?.({}, context as ExtensionContext);
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(directory, { recursive: true, force: true });
	}
});
