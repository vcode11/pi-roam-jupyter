// The notebook kind (`jupyter.notebooks.notebook`): a file-backed .ipynb notebook embedded in
// real JupyterLab 4 with live agent tools. Data only: server, worker, and web facets all import it.

import {
	arr,
	bool,
	editor,
	type IdOf,
	int,
	method,
	obj,
	oneOf,
	opt,
	participant,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { notebooksPlugin } from "./plugin.ts";

/** A notebook's main view (`jupyter.notebooks.notebook`). */
export const NotebookView = notebooksPlugin.view("notebook");

export const CellTypeSchema = oneOf("code", "markdown", "raw");

export const CellOutputSchema = obj({
	outputType: oneOf("stream", "display_data", "execute_result", "error"),
	name: opt(oneOf("stdout", "stderr")),
	text: opt(str()),
	executionCount: opt(int()),
	textPlain: opt(str()),
	textHtml: opt(str()),
	textMarkdown: opt(str()),
	imagePng: opt(str()),
	imageJpeg: opt(str()),
	imageSvg: opt(str()),
	ename: opt(str()),
	evalue: opt(str()),
	traceback: opt(arr(str())),
});

export type CellOutputRecord = Static<typeof CellOutputSchema>;

export const NotebookCellSchema = obj({
	id: str({ min: 1, max: 64 }),
	cellType: CellTypeSchema,
	source: str(),
	executionCount: opt(int()),
	outputs: arr(CellOutputSchema),
	running: bool(),
	lastActor: opt(str()),
});

export type NotebookCellRecord = Static<typeof NotebookCellSchema>;

export const NotebookConfigSchema = obj({
	machine: opt(MachineId),
	path: opt(str({ min: 1, max: 1024 })),
	pythonPath: opt(str({ min: 1, max: 1024 })),
});

export type NotebookConfigRecord = Static<typeof NotebookConfigSchema>;

export const KernelStateSchema = obj({
	status: oneOf("stopped", "starting", "idle", "busy", "error"),
	pythonPath: opt(str()),
	error: opt(str()),
});

export type KernelStateRecord = Static<typeof KernelStateSchema>;

export const FileSyncStateSchema = obj({
	synced: bool(),
	error: opt(str()),
});

export type FileSyncStateRecord = Static<typeof FileSyncStateSchema>;

export const NotebookStateSchema = obj({
	cells: arr(NotebookCellSchema),
	kernel: KernelStateSchema,
	fileSync: FileSyncStateSchema,
});

export type NotebookStateRecord = Static<typeof NotebookStateSchema>;

export const NotebookSnapshotSchema = obj({
	config: NotebookConfigSchema,
	cells: arr(NotebookCellSchema),
	kernel: KernelStateSchema,
	fileSync: FileSyncStateSchema,
});

export const OpenSessionResultSchema = obj({
	docUrl: str(),
	labUrl: str(),
	pythonPath: str(),
});

export const RunCellResultSchema = obj({
	status: oneOf("ok", "error", "abort"),
	executionCount: opt(int()),
	outputs: arr(CellOutputSchema),
});

export const NotebookKind = notebooksPlugin.thing("notebook", {
	version: 1,
	make: { atLeast: editor },
	input: obj({
		machine: opt(MachineId),
		path: opt(str({ min: 1, max: 1024 })),
		pythonPath: opt(str({ min: 1, max: 1024 })),
	}),
	state: {
		config: NotebookConfigSchema,
		cells: arr(NotebookCellSchema),
		kernel: KernelStateSchema,
		fileSync: FileSyncStateSchema,
	},
	methods: {
		/** Returns the current notebook configuration, cells, kernel state, and file sync status (read-only). */
		readSnapshot: method(undefined, NotebookSnapshotSchema),
		/** Links or updates the notebook's machine, .ipynb file path, or Python path and loads it from disk. */
		configure: method(
			obj({
				machine: opt(MachineId),
				path: opt(str({ min: 1, max: 1024 })),
				pythonPath: opt(str({ min: 1, max: 1024 })),
			}),
		),
		/** Starts (or reuses) the notebook's JupyterLab server and returns transient embed URLs (Write + Machine Use). */
		openSession: method(undefined, OpenSessionResultSchema),
		/** Reloads cells and outputs from the linked .ipynb file on disk. */
		reload: method(),
		/** Replaces a cell's source code or Markdown and saves losslessly to disk. */
		editCell: method(obj({ cellId: str({ min: 1, max: 64 }), source: str() })),
		/** Inserts a new cell after afterCellId (or at the end when omitted) and returns its id. */
		insertCell: method(
			obj({
				cellType: CellTypeSchema,
				source: opt(str()),
				afterCellId: opt(str({ min: 1, max: 64 })),
			}),
			obj({ cellId: str({ min: 1, max: 64 }) }),
		),
		/** Deletes a cell by id and saves losslessly to disk. */
		deleteCell: method(obj({ cellId: str({ min: 1, max: 64 }) })),
		/** Executes a single code cell on the live JupyterLab kernel and persists outputs to disk. */
		runCell: method(
			obj({
				cellId: str({ min: 1, max: 64 }),
				timeoutMs: opt(int({ min: 1000, max: 600_000 })),
			}),
			RunCellResultSchema,
		),
		/** Interrupts the currently running cell (SIGINT). */
		interrupt: method(),
		/** Restarts the notebook's kernel process cleanly. */
		restartKernel: method(),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["config", "cells", "kernel", "fileSync", "readSnapshot"],
			atLeast: viewer,
		},
		write: {
			label: messages.message("tickWrite"),
			gives: [
				"read",
				"configure",
				"openSession",
				"reload",
				"editCell",
				"insertCell",
				"deleteCell",
				"runCell",
				"interrupt",
				"restartKernel",
			],
			atLeast: participant,
		},
	},
});

export type NotebookId = IdOf<typeof NotebookKind>;
export const NotebookId = str<NotebookId>({ min: 1, max: 200 });
