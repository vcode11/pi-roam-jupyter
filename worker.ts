// The Jupyter notebooks plugin on a session's worker: agent tools for creating, inspecting,
// editing, and running .ipynb notebooks, plus @ mention expansion.

import {
	agentTool,
	arr,
	bool,
	type Context,
	type Ctx,
	contribute,
	defineFacet,
	int,
	invalid,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	type Reference,
	str,
	Workspace,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { conversationKey, type Location } from "@earendil-works/pi-roam/v1/harness";
import { type ConversationId, chord } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	MAKER_NOTE,
	makeAsAgents,
	SessionHarness,
	type SessionObjects,
	thingTools,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { type Budget, thingMention } from "@earendil-works/pi-roam/v1/worker/mentions";
import {
	type CellOutputRecord,
	CellTypeSchema,
	type NotebookCellRecord,
	NotebookId,
	NotebookKind,
} from "./contract.ts";
import { notebooksPlugin } from "./plugin.ts";

const OPEN = agentTool(Workspace.name, "open");
const NOTEBOOK_FROM = `\`notebook\` from ${agentTool(Workspace.name, "things")} or a make's answer`;

const INSTRUCTIONS = [
	"A notebook is a file-backed .ipynb Jupyter notebook edited and executed live beside the person.",
	`Create or open one with make (giving a relative or absolute .ipynb path), then show it with ${OPEN}({ thing: notebook }).`,
	"Use list_cells for a cheap overview (cell IDs, types, execution counts, and output previews) before reading full cells.",
	"Always address cells by their stable cell_id, never by array index.",
	"Use read_output_image to inspect matplotlib/PNG/JPEG plots on demand rather than dumping images on every read.",
	"Use run_cell to execute code on the session's Python environment (.venv is auto-detected); use interrupt or restart_kernel if a cell hangs.",
].join("\n");

function summarizeOutputs(outputs: readonly CellOutputRecord[]): {
	textSummary: string[];
	imageCount: number;
	hasError: boolean;
} {
	const textSummary: string[] = [];
	let imageCount = 0;
	let hasError = false;
	for (const out of outputs) {
		if (out.outputType === "stream" && out.text) {
			textSummary.push(`[${out.name ?? "stdout"}] ${out.text}`);
		} else if (out.outputType === "error") {
			hasError = true;
			const tb = out.traceback && out.traceback.length > 0 ? `\n${out.traceback.join("\n")}` : "";
			textSummary.push(`[error] ${out.ename ?? "Error"}: ${out.evalue ?? ""}${tb}`);
		} else {
			if (out.textPlain) textSummary.push(out.textPlain);
			if (out.imagePng || out.imageJpeg) imageCount++;
		}
	}
	return { textSummary, imageCount, hasError };
}

function previewCell(cell: NotebookCellRecord) {
	const lines = cell.source.length === 0 ? [] : cell.source.split("\n");
	const firstLine = (lines[0] ?? "").slice(0, 120);
	const { textSummary, imageCount, hasError } = summarizeOutputs(cell.outputs);
	const outputPreview = textSummary.join("\n").slice(0, 200);
	return {
		cell_id: cell.id,
		cell_type: cell.cellType,
		line_count: lines.length,
		first_line: firstLine,
		...(cell.executionCount !== undefined ? { execution_count: cell.executionCount } : {}),
		running: cell.running,
		output_count: cell.outputs.length,
		image_count: imageCount,
		has_error: hasError,
		...(outputPreview ? { output_preview: outputPreview } : {}),
	};
}

function slugName(name: string): string {
	const cleaned = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned || "notebook";
}

function resolvePath(folder: string, rawPath: string | undefined, name: string): string {
	if (!rawPath || rawPath.trim().length === 0) {
		const trimmedFolder = folder.endsWith("/") ? folder.slice(0, -1) : folder;
		return `${trimmedFolder}/${slugName(name)}.ipynb`;
	}
	const p = rawPath.trim();
	if (p.startsWith("/") || p.startsWith("~")) return p;
	const trimmedFolder = folder.endsWith("/") ? folder.slice(0, -1) : folder;
	return `${trimmedFolder}/${p}`;
}

type LocationOf = (conversation: ConversationId, context: Context) => Promise<Location | undefined>;

export default defineFacet((host, self) => {
	contribute(host, notebooksPlugin.id("agent"), (agentSelf) => {
		const harness = agentSelf.registry(SessionHarness);
		const locationOf: LocationOf = async (conversation, context) =>
			harness.value?.location(conversationKey(conversation), context);

		thingTools(agentSelf, NotebookKind, {
			description:
				"Jupyter notebooks (.ipynb): edit Markdown and code cells, run Python on live kernels, and inspect outputs.",
			instructions: INSTRUCTIONS,
			tools: ({ here }) => [
				makeTool(here, locationOf),
				listCellsTool(),
				readCellTool(),
				readOutputImageTool(),
				editCellTool(),
				insertCellTool(),
				deleteCellTool(),
				runCellTool(),
				interruptTool(),
				restartKernelTool(),
				reloadTool(),
			],
		});
	});

	thingMention(self, NotebookKind, { expand: expandNotebookMention });
});

async function expandNotebookMention(
	notebook: Reference<typeof NotebookKind.contract>,
	budget: Budget,
	ctx: Ctx<PiRoamPrincipal>,
) {
	const read = withTicks(notebook, "read");
	if (read === undefined) return { kind: "unavailable" } as const;
	const { config, cells, kernel } = await read.readSnapshot(ctx);
	const lines = [
		`Notebook path: ${config.path ?? "(unlinked)"} | Kernel: ${kernel.status}`,
		`Cells (${cells.length}):`,
	];
	for (const cell of cells) {
		const p = previewCell(cell);
		const tag = p.cell_type === "code" ? `[In ${p.execution_count ?? " "}]` : `[${p.cell_type}]`;
		lines.push(`- ${p.cell_id} ${tag}: ${p.first_line || "(empty)"}`);
	}
	const text = lines.slice(0, Math.max(2, budget.lines)).join("\n").slice(0, budget.bytes);
	return {
		kind: "expanded" as const,
		content: [{ type: "text" as const, text }],
	};
}

function makeTool(here: SessionObjects["here"], locationOf: LocationOf) {
	return defineTool({
		name: "make",
		description:
			`Creates or opens a file-backed .ipynb notebook in your session or a place (${WORKSPACE_FROM}). ` +
			"Defaults to the session's current machine and folder. If the .ipynb file exists, loads it; otherwise creates it. " +
			`Answers \`{ notebook, path }\`. Next, call ${OPEN}({ thing: notebook }). ${MAKER_NOTE}`,
		parameters: obj({
			workspace: opt(WorkspaceId),
			name: str({ min: 1, max: 200 }),
			path: opt(str({ min: 1, max: 1024 })),
			machine: opt(MachineId),
			python_path: opt(str({ min: 1, max: 1024 })),
		}),
		structuredOutputSchema: obj({
			notebook: NotebookId,
			path: opt(str()),
		}),
		execute: async ({ workspace, name, path, machine, python_path }, api, context) => {
			let resolvedMachine = machine;
			let resolvedPath = path;
			const loc = await locationOf(api.conversationId, context);
			if (loc) {
				resolvedMachine ??= loc.machine;
				resolvedPath = resolvePath(loc.folder, path, name);
			}
			const notebook = await chord(async (ctx) => {
				const id = await makeAsAgents(
					here,
					workspace,
					NotebookKind,
					{
						name,
						input: {
							...(resolvedMachine ? { machine: resolvedMachine } : {}),
							...(resolvedPath ? { path: resolvedPath } : {}),
							...(python_path ? { pythonPath: python_path } : {}),
						},
					},
					ctx,
				);
				if (resolvedMachine && resolvedPath) {
					const nb = await getThingWith(NotebookKind, id, "write", ctx);
					await nb.configure(
						{
							machine: resolvedMachine,
							path: resolvedPath,
							...(python_path ? { pythonPath: python_path } : {}),
						},
						ctx,
					);
				}
				return id;
			}, context);
			return answered({ notebook, ...(resolvedPath ? { path: resolvedPath } : {}) });
		},
	});
}

function listCellsTool() {
	return defineTool({
		name: "list-cells",
		description: `Lists all cells in a notebook (${NOTEBOOK_FROM}) with IDs, types, execution counts, and short output previews.`,
		parameters: obj({ notebook: NotebookId }),
		structuredOutputSchema: obj({
			path: opt(str()),
			kernel_status: str(),
			cells: arr(
				obj({
					cell_id: str(),
					cell_type: str(),
					line_count: int(),
					first_line: str(),
					execution_count: opt(int()),
					running: bool(),
					output_count: int(),
					image_count: int(),
					has_error: bool(),
					output_preview: opt(str()),
				}),
			),
		}),
		replay: "safe",
		execute: async ({ notebook }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const nb = await getThingWith(NotebookKind, notebook, "read", ctx);
					const { config, cells, kernel } = await nb.readSnapshot(ctx);
					return {
						...(config.path ? { path: config.path } : {}),
						kernel_status: kernel.status,
						cells: cells.map(previewCell),
					};
				}, context),
			),
	});
}

function readCellTool() {
	return defineTool({
		name: "read-cell",
		description: `Reads a single cell's full source and text outputs from a notebook (${NOTEBOOK_FROM}).`,
		parameters: obj({
			notebook: NotebookId,
			cell_id: str({ min: 1, max: 64 }),
		}),
		structuredOutputSchema: obj({
			cell_id: str(),
			cell_type: str(),
			source: str(),
			execution_count: opt(int()),
			running: bool(),
			text_outputs: arr(str()),
			image_output_indices: arr(int()),
		}),
		replay: "safe",
		execute: async ({ notebook, cell_id }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const nb = await getThingWith(NotebookKind, notebook, "read", ctx);
					const { cells } = await nb.readSnapshot(ctx);
					const cell = cells.find((c) => c.id === cell_id);
					if (!cell) throw invalid("args", `Cell ${cell_id} not found`);
					const { textSummary } = summarizeOutputs(cell.outputs);
					const imageIndices: number[] = [];
					cell.outputs.forEach((out, idx) => {
						if (out.imagePng || out.imageJpeg) imageIndices.push(idx);
					});
					return {
						cell_id: cell.id,
						cell_type: cell.cellType,
						source: cell.source,
						...(cell.executionCount !== undefined ? { execution_count: cell.executionCount } : {}),
						running: cell.running,
						text_outputs: textSummary,
						image_output_indices: imageIndices,
					};
				}, context),
			),
	});
}

const ImageBlock = obj({
	type: oneOf("image"),
	data: str(),
	mimeType: oneOf("image/png", "image/jpeg"),
});

function readOutputImageTool() {
	return defineTool({
		name: "read-output-image",
		description: `Reads a PNG or JPEG plot output from a cell (${NOTEBOOK_FROM}) as an image.`,
		parameters: obj({
			notebook: NotebookId,
			cell_id: str({ min: 1, max: 64 }),
			output_index: opt(int({ min: 0 })),
		}),
		structuredOutputSchema: obj({ image: ImageBlock, cell_id: str() }),
		replay: "safe",
		execute: async ({ notebook, cell_id, output_index }, _api, context) => {
			const found = await chord(async (ctx) => {
				const nb = await getThingWith(NotebookKind, notebook, "read", ctx);
				const { cells } = await nb.readSnapshot(ctx);
				const cell = cells.find((c) => c.id === cell_id);
				if (!cell) throw invalid("args", `Cell ${cell_id} not found`);
				const target =
					output_index !== undefined
						? cell.outputs[output_index]
						: cell.outputs.find((o) => o.imagePng || o.imageJpeg);
				if (!target) throw invalid("args", `No image output found on cell ${cell_id}`);
				if (target.imagePng)
					return { type: "image" as const, data: target.imagePng, mimeType: "image/png" as const };
				if (target.imageJpeg)
					return { type: "image" as const, data: target.imageJpeg, mimeType: "image/jpeg" as const };
				throw invalid("args", `Output ${output_index ?? 0} on cell ${cell_id} is not a PNG or JPEG image`);
			}, context);
			return {
				output: [found, { type: "text" as const, text: `Image output from cell ${cell_id} (${found.mimeType}).` }],
				structuredOutput: { image: found, cell_id },
			};
		},
	});
}

function editCellTool() {
	return defineTool({
		name: "edit-cell",
		description: `Replaces a cell's source text in a notebook (${NOTEBOOK_FROM}) and saves to disk.`,
		parameters: obj({
			notebook: NotebookId,
			cell_id: str({ min: 1, max: 64 }),
			source: str(),
		}),
		structuredOutputSchema: obj({}),
		execute: async ({ notebook, cell_id, source }, _api, context) => {
			await chord(
				async (ctx) =>
					(await getThingWith(NotebookKind, notebook, "write", ctx)).editCell({ cellId: cell_id, source }, ctx),
				context,
			);
			return answered({});
		},
	});
}

function insertCellTool() {
	return defineTool({
		name: "insert-cell",
		description: `Inserts a new code or markdown cell into a notebook (${NOTEBOOK_FROM}) and saves to disk. Answers \`{ cell_id }\`.`,
		parameters: obj({
			notebook: NotebookId,
			cell_type: CellTypeSchema,
			source: opt(str()),
			after_cell_id: opt(str({ min: 1, max: 64 })),
		}),
		structuredOutputSchema: obj({ cell_id: str() }),
		execute: async ({ notebook, cell_type, source, after_cell_id }, _api, context) => {
			const res = await chord(
				async (ctx) =>
					(await getThingWith(NotebookKind, notebook, "write", ctx)).insertCell(
						{
							cellType: cell_type,
							...(source !== undefined ? { source } : {}),
							...(after_cell_id !== undefined ? { afterCellId: after_cell_id } : {}),
						},
						ctx,
					),
				context,
			);
			return answered({ cell_id: res.cellId });
		},
	});
}

function deleteCellTool() {
	return defineTool({
		name: "delete-cell",
		description: `Deletes a cell by ID from a notebook (${NOTEBOOK_FROM}) and saves to disk.`,
		parameters: obj({
			notebook: NotebookId,
			cell_id: str({ min: 1, max: 64 }),
		}),
		structuredOutputSchema: obj({}),
		execute: async ({ notebook, cell_id }, _api, context) => {
			await chord(
				async (ctx) =>
					(await getThingWith(NotebookKind, notebook, "write", ctx)).deleteCell({ cellId: cell_id }, ctx),
				context,
			);
			return answered({});
		},
	});
}

function runCellTool() {
	return defineTool({
		name: "run-cell",
		description: `Executes a code cell on the notebook's live kernel (${NOTEBOOK_FROM}) and saves outputs to disk.`,
		parameters: obj({
			notebook: NotebookId,
			cell_id: str({ min: 1, max: 64 }),
			timeout_seconds: opt(int({ min: 1, max: 600 })),
		}),
		structuredOutputSchema: obj({
			status: str(),
			execution_count: opt(int()),
			text_outputs: arr(str()),
			image_count: int(),
			has_error: bool(),
		}),
		execute: async ({ notebook, cell_id, timeout_seconds }, _api, context) => {
			const res = await chord(
				async (ctx) =>
					(await getThingWith(NotebookKind, notebook, "write", ctx)).runCell(
						{
							cellId: cell_id,
							...(timeout_seconds !== undefined ? { timeoutMs: timeout_seconds * 1000 } : {}),
						},
						ctx,
					),
				context,
			);
			const { textSummary, imageCount, hasError } = summarizeOutputs(res.outputs);
			return answered({
				status: res.status,
				...(res.executionCount !== undefined ? { execution_count: res.executionCount } : {}),
				text_outputs: textSummary,
				image_count: imageCount,
				has_error: hasError,
			});
		},
	});
}

function interruptTool() {
	return defineTool({
		name: "interrupt",
		description: `Interrupts the currently running cell in a notebook (${NOTEBOOK_FROM}).`,
		parameters: obj({ notebook: NotebookId }),
		structuredOutputSchema: obj({}),
		execute: async ({ notebook }, _api, context) => {
			await chord(async (ctx) => (await getThingWith(NotebookKind, notebook, "write", ctx)).interrupt(ctx), context);
			return answered({});
		},
	});
}

function restartKernelTool() {
	return defineTool({
		name: "restart-kernel",
		description: `Restarts the Python kernel of a notebook (${NOTEBOOK_FROM}).`,
		parameters: obj({ notebook: NotebookId }),
		structuredOutputSchema: obj({}),
		execute: async ({ notebook }, _api, context) => {
			await chord(
				async (ctx) => (await getThingWith(NotebookKind, notebook, "write", ctx)).restartKernel(ctx),
				context,
			);
			return answered({});
		},
	});
}

function reloadTool() {
	return defineTool({
		name: "reload",
		description: `Reloads a notebook (${NOTEBOOK_FROM}) from its .ipynb file on disk.`,
		parameters: obj({ notebook: NotebookId }),
		structuredOutputSchema: obj({}),
		execute: async ({ notebook }, _api, context) => {
			await chord(async (ctx) => (await getThingWith(NotebookKind, notebook, "write", ctx)).reload(ctx), context);
			return answered({});
		},
	});
}
