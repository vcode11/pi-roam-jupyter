// Managed JupyterLab server bridge: launches `python -m jupyterlab` on This device
// on its own isolated loopback origin (http://127.0.0.1:<port>) so JupyterLab cannot
// access Pi Roam's origin or localStorage tokens, while agent tools execute against
// the exact same jupyter-server REST and Channels WebSocket API.

import { randomBytes, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { applyCarriageReturns, boundText, type CellOutput, MAX_IMAGE_BASE64_CHARS, stripAnsi } from "./nbformat.ts";

export type ExecuteResult = {
	status: "ok" | "error" | "abort";
	executionCount?: number;
	outputs: CellOutput[];
};

export interface JupyterLabBackend {
	readonly pythonPath: string;
	readonly docUrl: string;
	readonly labUrl: string;
	readonly alive: () => boolean;
	execute(
		code: string,
		options: {
			timeoutMs?: number;
			onOutput?: (output: CellOutput) => void;
		},
		context: Context,
	): Promise<ExecuteResult>;
	interrupt(context: Context): Promise<void>;
	restart(context: Context): Promise<void>;
	shutdown(): Promise<void>;
}

type JupyterSessionInfo = {
	id: string;
	path: string;
	kernel?: { id: string; name: string };
};

function expandHome(rawPath: string, home: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/")) {
		const base = home.endsWith("/") ? home.slice(0, -1) : home;
		return `${base}${trimmed.slice(1)}`;
	}
	return trimmed;
}

/** Reads optional default pythonPath from ~/.config/pi/jupyter.notebooks.json on the target machine (live, no restart). */
async function readConfigPython(env: ExecutionEnv, home: string, context: Context): Promise<string | undefined> {
	const configPath = expandHome("~/.config/pi/jupyter.notebooks.json", home);
	const res = await env.readTextFile(configPath, context);
	if (!res.ok) return undefined;
	try {
		const parsed = JSON.parse(res.value) as { pythonPath?: unknown };
		if (typeof parsed.pythonPath === "string" && parsed.pythonPath.trim().length > 0) {
			return expandHome(parsed.pythonPath, home);
		}
	} catch {
		// Ignore malformed user config file and fall through to next candidate.
	}
	return undefined;
}

/**
 * Resolves the Python executable in order:
 * 1. Explicit pythonPath on the notebook (expanding ~/)
 * 2. Project .venv / venv walking upward from startDir
 * 3. ~/.config/pi/jupyter.notebooks.json -> { "pythonPath": "..." } (read live, no server restart)
 * 4. PI_JUPYTER_PYTHON environment variable (expanding ~/)
 * 5. python3 on PATH
 */
export async function detectPython(
	env: ExecutionEnv,
	startDir: string,
	explicitPython: string | undefined,
	home: string,
	context: Context,
): Promise<string> {
	if (explicitPython && explicitPython.trim().length > 0) {
		return expandHome(explicitPython, home);
	}

	const candidates: string[] = [];
	let dir = startDir;
	for (let depth = 0; depth < 6; depth++) {
		candidates.push(`${dir}/.venv/bin/python`, `${dir}/venv/bin/python`, `${dir}/.venv/Scripts/python.exe`);
		const slash = dir.lastIndexOf("/");
		if (slash <= 0) break;
		dir = dir.slice(0, slash);
	}

	for (const candidate of candidates) {
		const exists = await env.exists(candidate, context);
		if (exists.ok && exists.value) return candidate;
	}

	const configPython = await readConfigPython(env, home, context);
	if (configPython !== undefined) return configPython;

	const envPython = process.env.PI_JUPYTER_PYTHON;
	if (envPython && envPython.trim().length > 0) {
		return expandHome(envPython, home);
	}

	return "python3";
}

function parseIopubOutput(msgType: string, content: Record<string, unknown>): CellOutput | undefined {
	if (msgType === "stream") {
		const name = content.name === "stderr" ? "stderr" : "stdout";
		const text = typeof content.text === "string" ? boundText(applyCarriageReturns(content.text)) : "";
		return { outputType: "stream", name, text };
	}
	if (msgType === "display_data" || msgType === "execute_result") {
		const data =
			typeof content.data === "object" && content.data !== null && !Array.isArray(content.data)
				? (content.data as Record<string, unknown>)
				: {};
		const out: CellOutput = {
			outputType: msgType,
			...(typeof content.execution_count === "number" ? { executionCount: content.execution_count } : {}),
		};
		if (typeof data["text/plain"] === "string") out.textPlain = boundText(data["text/plain"]);
		if (typeof data["text/html"] === "string") out.textHtml = boundText(data["text/html"]);
		if (typeof data["text/markdown"] === "string") out.textMarkdown = boundText(data["text/markdown"]);
		if (typeof data["image/png"] === "string") {
			const clean = data["image/png"].replace(/\s+/g, "");
			if (clean.length <= MAX_IMAGE_BASE64_CHARS) out.imagePng = clean;
		}
		if (typeof data["image/jpeg"] === "string") {
			const clean = data["image/jpeg"].replace(/\s+/g, "");
			if (clean.length <= MAX_IMAGE_BASE64_CHARS) out.imageJpeg = clean;
		}
		if (typeof data["image/svg+xml"] === "string" && data["image/svg+xml"].length <= MAX_IMAGE_BASE64_CHARS) {
			out.imageSvg = data["image/svg+xml"];
		}
		return out;
	}
	if (msgType === "error") {
		const ename = typeof content.ename === "string" ? content.ename : "Error";
		const evalue = typeof content.evalue === "string" ? content.evalue : "";
		const traceback = Array.isArray(content.traceback)
			? content.traceback.filter((l): l is string => typeof l === "string").map(stripAnsi)
			: [];
		return { outputType: "error", ename, evalue, traceback };
	}
	return undefined;
}

/**
 * Starts a managed `jupyterlab` server process rooted at `rootDir` for notebook `fileName`,
 * on its own loopback origin, passing the auth token via environment variable.
 */
export async function startJupyterLabServer(
	host: MachineHost,
	rootDir: string,
	fileName: string | undefined,
	explicitPython: string | undefined,
	onExit: (backend: JupyterLabBackend) => void,
	context: Context,
): Promise<JupyterLabBackend> {
	const pythonPath = await detectPython(host.env, rootDir, explicitPython, host.home, context);
	const token = randomBytes(24).toString("hex");
	const controller = new AbortController();
	const procContext = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);

	let resolvePort!: (port: number) => void;
	let rejectPort!: (err: Error) => void;
	const portReady = new Promise<number>((res, rej) => {
		resolvePort = res;
		rejectPort = rej;
	});

	let settled = false;
	let running = true;
	let logTail = "";

	const tornadoSettings = JSON.stringify({
		headers: {
			"Content-Security-Policy": "frame-ancestors http://127.0.0.1:*",
		},
	});

	const args = [
		pythonPath,
		"-m",
		"jupyterlab",
		"--no-browser",
		"--ServerApp.ip=127.0.0.1",
		"--ServerApp.port=0",
		"--ServerApp.port_retries=50",
		`--ServerApp.root_dir=${rootDir}`,
		"--ServerApp.terminals_enabled=False",
		"--ServerApp.shutdown_no_activity_timeout=3600",
		`--ServerApp.tornado_settings=${tornadoSettings}`,
	];

	const execPromise = host.env.exec(
		args,
		{
			cwd: rootDir,
			inheritEnv: true,
			env: {
				JUPYTER_TOKEN: token,
			},
			onOutput: (chunk) => {
				logTail = (logTail + chunk).slice(-8192);
				if (settled) return;
				const match = logTail.match(/https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)\//);
				if (match?.[1]) {
					settled = true;
					resolvePort(Number.parseInt(match[1], 10));
				}
			},
		},
		procContext,
	);

	let backendRef: JupyterLabBackend | undefined;

	void execPromise.then((res) => {
		running = false;
		if (!settled) {
			settled = true;
			const detail = logTail.trim() || (res.ok ? `exit code ${res.value.exitCode}` : res.error.message);
			rejectPort(
				new Error(
					`Failed to start JupyterLab with ${pythonPath}. Ensure jupyterlab is installed (pip install jupyterlab). Details: ${detail}`,
				),
			);
			return;
		}
		if (backendRef) onExit(backendRef);
	});

	const timeoutId = setTimeout(() => {
		if (!settled) {
			settled = true;
			controller.abort();
			rejectPort(
				new Error(
					`Timed out waiting for JupyterLab (${pythonPath}) to start. Logs: ${logTail.slice(-1000).trim()}`,
				),
			);
		}
	}, 30_000);

	let port: number;
	try {
		port = await portReady;
	} finally {
		clearTimeout(timeoutId);
	}

	const baseUrl = `http://127.0.0.1:${port}`;
	const docUrl = fileName
		? `${baseUrl}/doc/tree/${encodeURIComponent(fileName)}?token=${token}`
		: `${baseUrl}/lab?token=${token}`;
	const labUrl = fileName
		? `${baseUrl}/lab/tree/${encodeURIComponent(fileName)}?token=${token}`
		: `${baseUrl}/lab?token=${token}`;
	const authHeaders = {
		Authorization: `token ${token}`,
		"Content-Type": "application/json",
	};

	let healthy = false;
	for (let attempt = 0; attempt < 25; attempt++) {
		if (!running) break;
		try {
			const res = await fetch(`${baseUrl}/api/status`, { headers: authHeaders });
			if (res.ok) {
				healthy = true;
				break;
			}
		} catch {
			// Server still binding
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	if (!healthy) {
		controller.abort();
		throw new Error(`JupyterLab bound port ${port} but /api/status did not become ready.`);
	}

	async function findExistingKernelId(): Promise<string | undefined> {
		if (!fileName) return undefined;
		const listRes = await fetch(`${baseUrl}/api/sessions`, { headers: authHeaders });
		if (!listRes.ok) return undefined;
		const sessions = (await listRes.json()) as JupyterSessionInfo[];
		const existing = sessions.find((s) => s.path === fileName && s.kernel?.id);
		return existing?.kernel?.id;
	}

	async function ensureKernelId(): Promise<string> {
		const existing = await findExistingKernelId();
		if (existing) return existing;
		const sessionPath = fileName ?? "notebook.ipynb";

		const createRes = await fetch(`${baseUrl}/api/sessions`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				path: sessionPath,
				name: sessionPath,
				type: "notebook",
				kernel: { name: "python3" },
			}),
		});
		if (!createRes.ok) {
			throw new Error(`Failed to start Jupyter session: HTTP ${createRes.status}`);
		}
		const created = (await createRes.json()) as JupyterSessionInfo;
		if (!created.kernel?.id) {
			throw new Error("Jupyter server created a session without a kernel id");
		}
		return created.kernel.id;
	}

	const backend: JupyterLabBackend = {
		pythonPath,
		docUrl,
		labUrl,
		alive: () => running,

		async execute(code, options, ctx): Promise<ExecuteResult> {
			if (!running) throw new Error("JupyterLab server is no longer running");
			const kernelId = await ensureKernelId();
			const timeoutMs = options.timeoutMs ?? 120_000;
			const msgId = randomUUID();
			const sessionId = randomUUID();
			const wsUrl = `ws://127.0.0.1:${port}/api/kernels/${kernelId}/channels?token=${token}&session_id=${sessionId}`;

			return new Promise<ExecuteResult>((resolve, reject) => {
				const outputs: CellOutput[] = [];
				let replyStatus: "ok" | "error" | "abort" = "ok";
				let executionCount: number | undefined;
				let gotIdle = false;
				let gotReply = false;
				let done = false;

				const ws = new WebSocket(wsUrl);

				const bestEffortInterrupt = () => {
					void fetch(`${baseUrl}/api/kernels/${kernelId}/interrupt`, {
						method: "POST",
						headers: authHeaders,
					}).catch(() => {});
				};

				const onAbort = () => {
					replyStatus = "abort";
					bestEffortInterrupt();
					finish(new Error("Cell execution was cancelled"));
				};
				ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });

				const finish = (err?: Error) => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					ctx.abortSignal?.removeEventListener("abort", onAbort);
					try {
						ws.close();
					} catch {
						// Ignore close errors.
					}
					if (err) reject(err);
					else resolve({ status: replyStatus, executionCount, outputs });
				};

				const timer = setTimeout(() => {
					bestEffortInterrupt();
					const errOut: CellOutput = {
						outputType: "error",
						ename: "TimeoutError",
						evalue: `Cell execution timed out after ${Math.round(timeoutMs / 1000)}s and was interrupted.`,
						traceback: [],
					};
					outputs.push(errOut);
					options.onOutput?.(errOut);
					replyStatus = "error";
					finish();
				}, timeoutMs);

				ws.addEventListener("open", () => {
					const request = {
						header: {
							msg_id: msgId,
							username: "pi-roam",
							session: sessionId,
							msg_type: "execute_request",
							version: "5.3",
						},
						parent_header: {},
						metadata: {},
						content: {
							code,
							silent: false,
							store_history: true,
							user_expressions: {},
							allow_stdin: false,
							stop_on_error: true,
						},
						channel: "shell",
					};
					ws.send(JSON.stringify(request));
				});

				ws.addEventListener("message", (event) => {
					if (done) return;
					let msg: {
						parent_header?: { msg_id?: string };
						msg_type?: string;
						content?: Record<string, unknown>;
					};
					try {
						msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
					} catch {
						return;
					}
					if (msg.parent_header?.msg_id !== msgId) return;
					const mtype = msg.msg_type ?? "";
					const content = msg.content ?? {};

					if (mtype === "status" && content.execution_state === "idle") {
						gotIdle = true;
					} else if (mtype === "execute_reply") {
						gotReply = true;
						if (content.status === "error" || content.status === "abort") {
							replyStatus = content.status;
						}
						if (typeof content.execution_count === "number") {
							executionCount = content.execution_count;
						}
					} else {
						const out = parseIopubOutput(mtype, content);
						if (out) {
							outputs.push(out);
							options.onOutput?.(out);
						}
					}

					if (gotIdle && gotReply) {
						finish();
					}
				});

				ws.addEventListener("close", () => {
					if (!done) {
						finish(new Error("WebSocket connection to Jupyter kernel closed unexpectedly"));
					}
				});

				ws.addEventListener("error", () => {
					finish(new Error("WebSocket connection to Jupyter kernel failed"));
				});
			});
		},

		async interrupt(_ctx) {
			if (!running) return;
			const kernelId = await findExistingKernelId();
			if (!kernelId) return;
			const res = await fetch(`${baseUrl}/api/kernels/${kernelId}/interrupt`, {
				method: "POST",
				headers: authHeaders,
			});
			if (!res.ok) throw new Error(`Kernel interrupt failed: HTTP ${res.status}`);
		},

		async restart(_ctx) {
			if (!running) return;
			const kernelId = await findExistingKernelId();
			if (!kernelId) return;
			const res = await fetch(`${baseUrl}/api/kernels/${kernelId}/restart`, {
				method: "POST",
				headers: authHeaders,
			});
			if (!res.ok) throw new Error(`Kernel restart failed: HTTP ${res.status}`);
		},

		async shutdown() {
			if (!running) return;
			running = false;
			try {
				await fetch(`${baseUrl}/api/shutdown`, {
					method: "POST",
					headers: authHeaders,
				});
			} catch {
				// Best-effort graceful shutdown.
			} finally {
				controller.abort();
			}
		},
	};
	backendRef = backend;
	return backend;
}
