// The notebook kind on the server: manages lossless .ipynb file sync via pi.environments,
// enforces machine permissions, and manages isolated loopback JupyterLab servers per notebook.

import {
	type Caller,
	type Context,
	type Ctx,
	callerKeyOf,
	contribute,
	defineFacet,
	invalid,
	type PiRoamPrincipal,
	type Reference,
	type Self,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { Gives, Http, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	MachineConnections,
	type MachineHost,
	type MachineKeep,
	machineAnswer,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { PlaceFoldersOf } from "@earendil-works/pi-roam/v1/server/files";
import {
	type CellOutputRecord,
	type NotebookCellRecord,
	type NotebookConfigRecord,
	NotebookConfigSchema,
	NotebookKind,
	type NotebookStateRecord,
	NotebookStateSchema,
} from "./contract.ts";
import { type JupyterLabBackend, startJupyterLabServer } from "./jupyter-server-bridge.ts";
import {
	appendOutput,
	type CellOutput,
	emptyNotebookFile,
	type NotebookCell,
	type NotebookFile,
	newCellId,
	parseIpynb,
	serializeIpynb,
	serializeOutput,
} from "./nbformat.ts";
import { notebooksPlugin } from "./plugin.ts";

const NotebookConfig = notebooksPlugin.thingValue(NotebookKind, "config", {
	version: 1,
	schema: NotebookConfigSchema,
	empty: {},
});

const NotebookState = notebooksPlugin.thingValue(NotebookKind, "state", {
	version: 3,
	schema: NotebookStateSchema,
	empty: {
		cells: [],
		kernel: { status: "stopped" },
		fileSync: { synced: false },
	},
	migrate: (old): NotebookStateRecord => {
		const prev = (old ?? {}) as Partial<NotebookStateRecord>;
		const prevKernel = prev.kernel as { status?: string; pythonPath?: string; error?: string } | undefined;
		return {
			cells: Array.isArray(prev.cells) ? prev.cells : [],
			kernel: {
				status: "stopped" as const,
				...(prevKernel?.pythonPath ? { pythonPath: prevKernel.pythonPath } : {}),
			},
			fileSync: prev.fileSync ?? { synced: false },
		};
	},
});

export interface NotebookServerDeps {
	reachHost?: (
		self: Self,
		workspace: WorkspaceId,
		machine: MachineId,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
	) => Promise<MachineHost>;
	startKernel?: (
		host: MachineHost,
		cwd: string,
		fileName: string | undefined,
		pythonPath: string | undefined,
		onExit: (backend: JupyterLabBackend) => void,
		ctx: Context,
	) => Promise<JupyterLabBackend>;
}

function toOutputRecord(out: CellOutput): CellOutputRecord {
	if (out.outputType === "stream") {
		return { outputType: "stream", name: out.name, text: out.text };
	}
	if (out.outputType === "error") {
		return {
			outputType: "error",
			ename: out.ename,
			evalue: out.evalue,
			traceback: out.traceback,
		};
	}
	return {
		outputType: out.outputType,
		...(out.executionCount !== undefined ? { executionCount: out.executionCount } : {}),
		...(out.textPlain !== undefined ? { textPlain: out.textPlain } : {}),
		...(out.textHtml !== undefined ? { textHtml: out.textHtml } : {}),
		...(out.textMarkdown !== undefined ? { textMarkdown: out.textMarkdown } : {}),
		...(out.imagePng !== undefined ? { imagePng: out.imagePng } : {}),
		...(out.imageJpeg !== undefined ? { imageJpeg: out.imageJpeg } : {}),
		...(out.imageSvg !== undefined ? { imageSvg: out.imageSvg } : {}),
	};
}

function toCellRecord(cell: NotebookCell, lastActor?: string): NotebookCellRecord {
	return {
		id: cell.id,
		cellType: cell.cellType,
		source: cell.source,
		...(cell.executionCount !== undefined ? { executionCount: cell.executionCount } : {}),
		outputs: cell.outputs.map(toOutputRecord),
		running: false,
		...(lastActor ? { lastActor } : {}),
	};
}

function parentDir(filePath: string): string {
	const idx = filePath.lastIndexOf("/");
	if (idx <= 0) return "/";
	return filePath.slice(0, idx);
}

function baseName(filePath: string): string {
	const idx = filePath.lastIndexOf("/");
	return idx === -1 ? filePath : filePath.slice(idx + 1);
}

function callerLabel(caller: Caller): string {
	if (caller.kind === "agent") return "agent";
	if (caller.kind === "person") return "person";
	return "server";
}

async function reachThisDevice(
	things: Reference<typeof Things>,
	keep: () => MachineKeep,
	workspace: WorkspaceId,
	machine: MachineId,
	caller: Caller,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<MachineHost> {
	const answer = await machineAnswer(things, workspace, machine, caller, ctx);
	checkMachine(machine, caller, answer);

	const serverAnswer = await things.answerOf(
		{ workspace, thing: machine, callerKey: callerKeyOf({ kind: "server" }) },
		ctx,
	);
	if (serverAnswer !== null && serverAnswer.kind !== ThisDevice.name) {
		throw invalid(
			"args",
			`jupyter.notebooks currently supports only "This device" (${ThisDevice.name}); remote machine kind "${serverAnswer.kind}" is not supported yet.`,
		);
	}

	const host = await reachMachine(things, keep(), workspace, machine, ctx);
	if (host === undefined) {
		throw invalid("args", `jupyter.notebooks: machine ${machine} could not be reached`);
	}
	return host;
}

export function registerNotebookServer(
	host: Parameters<Parameters<typeof defineFacet>[0]>[0],
	deps: NotebookServerDeps = {},
): void {
	const startKernelFn = deps.startKernel ?? startJupyterLabServer;

	const kernels = new Map<ThingId, JupyterLabBackend>();
	const starting = new Map<ThingId, Promise<JupyterLabBackend>>();
	const mutationQueues = new Map<ThingId, Promise<void>>();

	function enqueueMutation<T>(thing: ThingId, fn: () => Promise<T>): Promise<T> {
		const prev = mutationQueues.get(thing) ?? Promise.resolve();
		const next = prev.then(fn, fn);
		const settled = next.then(
			() => undefined,
			() => undefined,
		);
		mutationQueues.set(thing, settled);
		return next;
	}

	async function stopKernelFor(thing: ThingId): Promise<void> {
		const inflight = starting.get(thing);
		starting.delete(thing);
		if (inflight) {
			try {
				const started = await inflight;
				await started.shutdown();
			} catch {
				// Ignore failed startup during stop.
			}
		}
		const existing = kernels.get(thing);
		if (!existing) return;
		kernels.delete(thing);
		await existing.shutdown();
	}

	// Shut down all managed JupyterLab servers (running or starting) when the plugin facet reloads or stops.
	if (!deps.startKernel) {
		contribute(host, notebooksPlugin.id("lifecycle"), (self) => {
			self.open(
				async () => undefined,
				async () => {
					const all = new Set<ThingId>([...kernels.keys(), ...starting.keys()]);
					await Promise.allSettled([...all].map((id) => stopKernelFor(id)));
				},
			);
		});
	}

	thingServer(host, NotebookKind, {
		values: [NotebookConfig, NotebookState],
		implement: ({ thing, workspace, caller, self }) => {
			const config = NotebookConfig.at(self, thing);
			const state = NotebookState.at(self, thing);
			const things = deps.reachHost ? undefined : self.get(Things, {});
			const connections = deps.reachHost ? undefined : self.registry(MachineConnections);
			const given = deps.reachHost
				? undefined
				: self.get(Gives, { workspace, callerKey: callerKeyOf(caller) }).answers;

			function resolveDefaultMachine(): MachineId | undefined {
				const existing = config.value.value.machine;
				if (existing) return existing;
				if (deps.reachHost) return "machine-1" as MachineId;
				const answers = given?.value ?? {};
				for (const [id, entry] of Object.entries(answers)) {
					if (entry.kind === ThisDevice.name) return id as MachineId;
				}
				return undefined;
			}

			async function reachHostFor(machine: MachineId, ctx: Ctx<PiRoamPrincipal>): Promise<MachineHost> {
				if (deps.reachHost) {
					return deps.reachHost(self, workspace, machine, caller, ctx);
				}
				return reachThisDevice(things!, () => connections!.value, workspace, machine, caller, ctx);
			}

			async function getMachineAndPath(ctx: Ctx<PiRoamPrincipal>): Promise<{
				machineHost: MachineHost;
				filePath: string;
				cfg: NotebookConfigRecord;
			}> {
				const cfg = config.value.value;
				const machine = cfg.machine ?? resolveDefaultMachine();
				if (!machine || !cfg.path) {
					throw invalid("args", "Notebook has no linked machine or .ipynb file path. Call configure first.");
				}
				const machineHost = await reachHostFor(machine, ctx);
				return { machineHost, filePath: cfg.path, cfg: { ...cfg, machine } };
			}

			/** Reads the latest .ipynb from disk without creating or mutating files. */
			async function readDiskFile(
				machineHost: MachineHost,
				filePath: string,
				ctx: Ctx<PiRoamPrincipal>,
			): Promise<NotebookFile | undefined> {
				const exists = await machineHost.env.exists(filePath, ctx);
				if (!exists.ok || !exists.value) return undefined;
				const readRes = await machineHost.env.readTextFile(filePath, ctx);
				if (!readRes.ok) {
					throw invalid("args", `Failed to read ${filePath}: ${readRes.error.message}`);
				}
				return parseIpynb(readRes.value);
			}

			/** Reads the latest .ipynb from disk (creating an empty one if missing) and updates Chord state. */
			async function loadOrCreateFromDisk(ctx: Ctx<PiRoamPrincipal>): Promise<NotebookFile> {
				const { machineHost, filePath } = await getMachineAndPath(ctx);
				let file = await readDiskFile(machineHost, filePath, ctx);
				if (!file) {
					file = emptyNotebookFile();
					const writeRes = await machineHost.env.writeFile(filePath, serializeIpynb(file), ctx);
					if (!writeRes.ok) {
						await state.update((cur) => {
							cur.fileSync = { synced: false, error: writeRes.error.message };
							return cur;
						}, ctx);
						throw invalid("args", `Failed to create ${filePath}: ${writeRes.error.message}`);
					}
				}
				await state.update((cur) => {
					cur.cells = file.cells.map((c) => toCellRecord(c));
					cur.fileSync = { synced: true };
					return cur;
				}, ctx);
				return file;
			}

			/** Losslessly reads the latest .ipynb from disk, applies a mutation under a per-notebook lock, writes back, and syncs state. */
			function mutateDiskFile<T>(ctx: Ctx<PiRoamPrincipal>, mutate: (file: NotebookFile) => T): Promise<T> {
				return enqueueMutation(thing, async () => {
					const { machineHost, filePath } = await getMachineAndPath(ctx);
					const file = (await readDiskFile(machineHost, filePath, ctx)) ?? emptyNotebookFile();
					const result = mutate(file);
					const writeRes = await machineHost.env.writeFile(filePath, serializeIpynb(file), ctx);
					if (!writeRes.ok) {
						await state.update((cur) => {
							cur.fileSync = { synced: false, error: writeRes.error.message };
							return cur;
						}, ctx);
						throw invalid("args", `Failed to save ${filePath}: ${writeRes.error.message}`);
					}
					const actor = callerLabel(caller);
					await state.update((cur) => {
						cur.cells = file.cells.map((c) => toCellRecord(c, actor));
						cur.fileSync = { synced: true };
						return cur;
					}, ctx);
					return result;
				});
			}

			/** Enforces machine access FIRST, then returns or starts the single JupyterLab server for this notebook. */
			async function ensureKernel(ctx: Ctx<PiRoamPrincipal>): Promise<JupyterLabBackend> {
				const cfg = config.value.value;
				const machine = cfg.machine ?? resolveDefaultMachine();
				if (!machine) {
					throw invalid("args", 'No "This device" machine is available in this workspace.');
				}
				const machineHost = await reachHostFor(machine, ctx);
				let rootDir: string;
				if (cfg.path) {
					rootDir = parentDir(cfg.path);
				} else {
					let sessionFolder: string | undefined;
					try {
						const placeFolders = await ctx.get(PlaceFoldersOf, { workspace, machine });
						const folders = placeFolders.folders.value;
						if (folders.length > 0) sessionFolder = folders[0];
					} catch {
						// PlaceFoldersOf unavailable (e.g. unit tests); fall back to machine home.
					}
					rootDir = sessionFolder ?? machineHost.home;
				}
				const fileName = cfg.path ? baseName(cfg.path) : undefined;

				const existing = kernels.get(thing);
				if (existing?.alive()) return existing;
				if (existing) kernels.delete(thing);

				const inflight = starting.get(thing);
				if (inflight) return inflight;

				await state.update((cur) => {
					cur.kernel = { status: "starting", ...(cfg.pythonPath ? { pythonPath: cfg.pythonPath } : {}) };
					return cur;
				}, ctx);

				const promise = startKernelFn(
					machineHost,
					rootDir,
					fileName,
					cfg.pythonPath,
					(exited) => {
						if (kernels.get(thing) === exited) {
							kernels.delete(thing);
						}
					},
					ctx,
				);
				starting.set(thing, promise);

				try {
					const backend = await promise;
					kernels.set(thing, backend);
					await state.update((cur) => {
						cur.kernel = { status: "idle", pythonPath: backend.pythonPath };
						return cur;
					}, ctx);
					return backend;
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					await state.update((cur) => {
						cur.kernel = { status: "error", error: message };
						return cur;
					}, ctx);
					throw error;
				} finally {
					if (starting.get(thing) === promise) {
						starting.delete(thing);
					}
				}
			}

			return {
				config: () => config.value,
				cells: () => self.derive([state.value], ([s]) => s.cells),
				kernel: () => self.derive([state.value], ([s]) => s.kernel),
				fileSync: () => self.derive([state.value], ([s]) => s.fileSync),

				/** Strictly read-only snapshot: reads latest .ipynb from disk without mutating files or state. */
				readSnapshot: async (ctx) => {
					const cfg = config.value.value;
					const cur = state.value.value;
					const liveBackend = kernels.get(thing);
					const liveStatus = liveBackend?.alive()
						? cur.kernel.status === "busy"
							? "busy"
							: "idle"
						: cur.kernel.status === "error"
							? "error"
							: "stopped";

					if (cfg.machine && cfg.path) {
						try {
							const machineHost = await reachHostFor(cfg.machine, ctx);
							const diskFile = await readDiskFile(machineHost, cfg.path, ctx);
							if (diskFile) {
								return {
									config: cfg,
									cells: diskFile.cells.map((c) => toCellRecord(c)),
									kernel: { ...cur.kernel, status: liveStatus },
									fileSync: { synced: true },
								};
							}
						} catch {
							// Fall back to last cached state if caller lacks machine access.
						}
					}
					return {
						config: cfg,
						cells: cur.cells,
						kernel: { ...cur.kernel, status: liveStatus },
						fileSync: cur.fileSync,
					};
				},

				configure: async (args, ctx) => {
					const prev = config.value.value;
					const resolvedMachine = args.machine ?? prev.machine ?? resolveDefaultMachine();
					// Enforce machine Use/Work BEFORE persisting any config change (prevents Participant privilege escalation).
					if (resolvedMachine !== undefined) {
						await reachHostFor(resolvedMachine, ctx);
					}
					const next: NotebookConfigRecord = {
						...(resolvedMachine !== undefined ? { machine: resolvedMachine } : {}),
						...(args.path !== undefined ? { path: args.path } : prev.path ? { path: prev.path } : {}),
						...(args.pythonPath !== undefined
							? { pythonPath: args.pythonPath }
							: prev.pythonPath
								? { pythonPath: prev.pythonPath }
								: {}),
					};
					const changed =
						prev.pythonPath !== next.pythonPath || prev.machine !== next.machine || prev.path !== next.path;
					await config.update(() => next, ctx);
					if (changed) {
						await stopKernelFor(thing);
						await state.update((cur) => {
							cur.kernel = { status: "stopped" };
							return cur;
						}, ctx);
					}
					if (next.machine && next.path) {
						await loadOrCreateFromDisk(ctx);
					}
					return null;
				},

				openSession: async (ctx) => {
					if (config.value.value.path) {
						await loadOrCreateFromDisk(ctx);
					}
					const backend = await ensureKernel(ctx);
					return {
						docUrl: backend.docUrl,
						labUrl: backend.labUrl,
						pythonPath: backend.pythonPath,
					};
				},

				reload: async (ctx) => {
					await loadOrCreateFromDisk(ctx);
					return null;
				},

				editCell: async ({ cellId, source }, ctx) => {
					await mutateDiskFile(ctx, (file) => {
						const cell = file.cells.find((c) => c.id === cellId);
						if (!cell) throw invalid("args", `Cell ${cellId} not found`);
						cell.source = source;
					});
					return null;
				},

				insertCell: async ({ cellType, source, afterCellId }, ctx) => {
					const cellId = await mutateDiskFile(ctx, (file) => {
						const id = newCellId();
						const newCell: NotebookCell = {
							id,
							cellType,
							source: source ?? "",
							outputs: [],
						};
						if (afterCellId === undefined) {
							file.cells.push(newCell);
						} else {
							const idx = file.cells.findIndex((c) => c.id === afterCellId);
							if (idx === -1) file.cells.push(newCell);
							else file.cells.splice(idx + 1, 0, newCell);
						}
						return id;
					});
					return { cellId };
				},

				deleteCell: async ({ cellId }, ctx) => {
					await mutateDiskFile(ctx, (file) => {
						const idx = file.cells.findIndex((c) => c.id === cellId);
						if (idx === -1) throw invalid("args", `Cell ${cellId} not found`);
						file.cells.splice(idx, 1);
					});
					return null;
				},

				runCell: async ({ cellId, timeoutMs }, ctx) => {
					const { machineHost, filePath } = await getMachineAndPath(ctx);
					const file = (await readDiskFile(machineHost, filePath, ctx)) ?? emptyNotebookFile();
					const target = file.cells.find((c) => c.id === cellId);
					if (!target) throw invalid("args", `Cell ${cellId} not found`);
					if (target.cellType !== "code") {
						throw invalid("args", `Cell ${cellId} is a ${target.cellType} cell, not a code cell`);
					}

					const backend = await ensureKernel(ctx);
					const actor = callerLabel(caller);

					await state.update((cur) => {
						cur.kernel = { status: "busy", pythonPath: backend.pythonPath };
						cur.cells = file.cells.map((c) =>
							c.id === cellId ? { ...toCellRecord(c, actor), running: true, outputs: [] } : toCellRecord(c),
						);
						return cur;
					}, ctx);

					let liveOutputs: CellOutput[] = [];
					try {
						const result = await backend.execute(
							target.source,
							{
								timeoutMs,
								onOutput: (out) => {
									liveOutputs = appendOutput(liveOutputs, out);
								},
							},
							ctx,
						);

						const finalRecords = liveOutputs.map(toOutputRecord);
						await mutateDiskFile(ctx, (latestFile) => {
							const latestCell = latestFile.cells.find((c) => c.id === cellId);
							if (latestCell) {
								latestCell.executionCount = result.executionCount;
								latestCell.outputs = liveOutputs;
								latestCell.rawOutputs = liveOutputs.map(serializeOutput);
							}
						});

						return {
							status: result.status,
							...(result.executionCount !== undefined ? { executionCount: result.executionCount } : {}),
							outputs: finalRecords,
						};
					} finally {
						await state.update((cur) => {
							cur.kernel = { status: backend.alive() ? "idle" : "stopped", pythonPath: backend.pythonPath };
							cur.cells = cur.cells.map((c) => (c.id === cellId ? { ...c, running: false } : c));
							return cur;
						}, ctx);
					}
				},

				interrupt: async (ctx) => {
					await getMachineAndPath(ctx);
					const backend = kernels.get(thing);
					if (backend?.alive()) {
						await backend.interrupt(ctx);
					}
					return null;
				},

				restartKernel: async (ctx) => {
					await getMachineAndPath(ctx);
					const backend = kernels.get(thing);
					if (backend?.alive()) {
						await state.update((cur) => {
							cur.kernel = { status: "starting", pythonPath: backend.pythonPath };
							return cur;
						}, ctx);
						try {
							await backend.restart(ctx);
						} finally {
							await state.update((cur) => {
								cur.kernel = { status: backend.alive() ? "idle" : "stopped", pythonPath: backend.pythonPath };
								return cur;
							}, ctx);
						}
					} else {
						await ensureKernel(ctx);
					}
					return null;
				},
			};
		},

		making: async ({ thing, input }, ctx) => {
			const cfg: NotebookConfigRecord = {
				...(input.machine ? { machine: input.machine } : {}),
				...(input.path ? { path: input.path } : {}),
				...(input.pythonPath ? { pythonPath: input.pythonPath } : {}),
			};
			await NotebookConfig.start(thing, cfg, ctx);
			await NotebookState.start(
				thing,
				{
					cells: emptyNotebookFile().cells.map((c) => toCellRecord(c)),
					kernel: { status: "stopped" },
					fileSync: { synced: false },
				},
				ctx,
			);
		},

		deleted: async (thing) => {
			await stopKernelFor(thing);
		},
	});
}

export default defineFacet((host) => {
	contribute(host, notebooksPlugin.id("csp"), (self) => {
		self.contribute(Http, {
			csp: {
				"frame-src": ["http://127.0.0.1:*"],
			},
		});
	});
	registerNotebookServer(host);
});
