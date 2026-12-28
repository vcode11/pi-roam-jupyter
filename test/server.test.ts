// Server tests for jupyter.notebooks.notebook: verifies lossless file-backed .ipynb sync,
// cell CRUD, transient openSession URLs, mock kernel execution/interrupt/restart, and permissions.

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, defineFacet, until } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { NotebookKind } from "../contract.ts";
import { detectPython, type JupyterLabBackend } from "../jupyter-server-bridge.ts";
import { parseIpynb } from "../nbformat.ts";
import { notebooksPlugin } from "../plugin.ts";
import { registerNotebookServer } from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE_MACHINE = "machine-1" as MachineId;

let files: Map<string, string>;
let execCount: number;
let interrupted: boolean;
let restarted: boolean;
let k: KindServer<typeof NotebookKind>;

function createFakeHost(): MachineHost {
	const env = {
		exists: async (p: string) => ({ ok: true as const, value: files.has(p) }),
		readTextFile: async (p: string) => {
			const val = files.get(p);
			if (val === undefined) return { ok: false as const, error: new Error(`ENOENT: ${p}`) };
			return { ok: true as const, value: val };
		},
		writeFile: async (p: string, content: string | Uint8Array) => {
			files.set(p, typeof content === "string" ? content : new TextDecoder().decode(content));
			return { ok: true as const, value: undefined };
		},
	} as unknown as ExecutionEnv;

	return {
		env,
		home: "/tmp" as MachineHost["home"],
		hidden: [],
		platform: "posix",
		uploads: "/tmp/uploads",
		fetch: async () => new Response("ok"),
	};
}

function createFakeKernel(): JupyterLabBackend {
	let isAlive = true;
	return {
		pythonPath: "/project/.venv/bin/python",
		docUrl: "http://127.0.0.1:8888/doc/tree/demo.ipynb?token=secret",
		labUrl: "http://127.0.0.1:8888/lab/tree/demo.ipynb?token=secret",
		alive: () => isAlive,
		async execute(code, options) {
			execCount++;
			if (code.includes("raise")) {
				const errOut = {
					outputType: "error" as const,
					ename: "ValueError",
					evalue: "boom",
					traceback: ["ValueError: boom"],
				};
				options.onOutput?.(errOut);
				return { status: "error", executionCount: execCount, outputs: [errOut] };
			}
			const out = {
				outputType: "stream" as const,
				name: "stdout" as const,
				text: `ran:${code.trim()}\n`,
			};
			options.onOutput?.(out);
			return { status: "ok", executionCount: execCount, outputs: [out] };
		},
		async interrupt() {
			interrupted = true;
		},
		async restart() {
			restarted = true;
			execCount = 0;
		},
		async shutdown() {
			isAlive = false;
		},
	};
}

beforeEach(async () => {
	files = new Map();
	execCount = 0;
	interrupted = false;
	restarted = false;
	const testFacet = defineFacet((host) => {
		registerNotebookServer(host, {
			reachHost: async () => createFakeHost(),
			startKernel: async () => createFakeKernel(),
		});
	});
	k = await kindServer({ name: notebooksPlugin.name, root: ROOT, server: testFacet }, NotebookKind, context);
});

afterEach(() => k.close());

it("creates, opens session, edits, runs cells, and persists valid .ipynb JSON to disk", async () => {
	const ann = await k.person("Ann");
	const nb = await k.thingIn(k.pi);
	await k.role(k.pi, nb, { kind: "person", person: ann.person }, "participant");

	await k.holding(ann, k.pi, nb, async (ref, ctx) => {
		await ref.configure!({ machine: FAKE_MACHINE, path: "/project/demo.ipynb" }, ctx);
		assert.ok(files.has("/project/demo.ipynb"), "should create .ipynb on disk");

		const session = await ref.openSession!(ctx);
		assert.equal(session.docUrl, "http://127.0.0.1:8888/doc/tree/demo.ipynb?token=secret");

		const { cellId } = await ref.insertCell!({ cellType: "code", source: "print(42)" }, ctx);
		await until(ref.cells!, (cells) => cells.some((c) => c.id === cellId), within("inserted cell", ctx));

		const result = await ref.runCell!({ cellId }, ctx);
		assert.equal(result.status, "ok");
		assert.equal(result.executionCount, 1);
		assert.equal(result.outputs[0]?.text, "ran:print(42)\n");

		const onDisk = parseIpynb(files.get("/project/demo.ipynb") ?? "");
		const diskCell = onDisk.cells.find((c) => c.id === cellId);
		assert.ok(diskCell, "cell should be written to .ipynb");
		assert.equal(diskCell.executionCount, 1);
		assert.equal(diskCell.outputs.length, 1);

		await ref.interrupt!(ctx);
		assert.equal(interrupted, true);

		await ref.restartKernel!(ctx);
		assert.equal(restarted, true);

		await ref.deleteCell!({ cellId }, ctx);
		await until(ref.cells!, (cells) => !cells.some((c) => c.id === cellId), within("deleted cell", ctx));
	});
});

it("preserves external disk edits and custom metadata when an agent inserts a cell", async () => {
	const ann = await k.person("Ann");
	const nb = await k.thingIn(k.pi);
	await k.role(k.pi, nb, { kind: "person", person: ann.person }, "participant");

	await k.holding(ann, k.pi, nb, async (ref, ctx) => {
		await ref.configure!({ machine: FAKE_MACHINE, path: "/project/ext.ipynb" }, ctx);

		// Simulate the person saving a cell with custom metadata in JupyterLab.
		files.set(
			"/project/ext.ipynb",
			JSON.stringify({
				nbformat: 4,
				nbformat_minor: 5,
				metadata: { custom_top: true },
				cells: [
					{
						cell_type: "code",
						id: "user-1",
						execution_count: 7,
						metadata: { tags: ["keep-me"] },
						source: ["x = 123"],
						outputs: [],
					},
				],
			}),
		);

		await ref.insertCell!({ cellType: "code", source: "print(x)" }, ctx);
		const saved = JSON.parse(files.get("/project/ext.ipynb") ?? "{}") as {
			metadata: { custom_top?: boolean };
			cells: { id: string; metadata: { tags?: string[] } }[];
		};
		assert.equal(saved.metadata.custom_top, true);
		assert.equal(saved.cells.length, 2);
		assert.deepEqual(saved.cells[0]?.metadata.tags, ["keep-me"]);
	});
});

it("lets a Viewer read cells but refuses openSession, edit, and run methods", async () => {
	const ann = await k.person("Ann");
	const nb = await k.thingIn(k.pi);
	await k.role(k.pi, nb, { kind: "person", person: ann.person }, "viewer");

	await k.holding(ann, k.pi, nb, async (ref, ctx) => {
		assert.equal(ref.openSession, undefined);
		assert.equal(ref.editCell, undefined);
		assert.equal(ref.runCell, undefined);
		assert.equal(ref.interrupt, undefined);
		await until(ref.cells!, (cells) => cells.length === 1, within("initial cell", ctx));
	});
});

it("detectPython reads ~/.config/pi/jupyter.notebooks.json live and expands ~/", async () => {
	files.set("/home/user/.config/pi/jupyter.notebooks.json", JSON.stringify({ pythonPath: "~/.ml/bin/python" }));
	const host = createFakeHost();
	const found = await detectPython(host.env, "/home/user/scratch", undefined, "/home/user", context);
	assert.equal(found, "/home/user/.ml/bin/python");
});
