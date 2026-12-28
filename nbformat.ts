// nbformat v4.5 parser, normalizer, and lossless serializer for .ipynb files.
// Pure TypeScript with no Node or browser-only dependencies so server, worker, and tests can share it.

export type CellType = "code" | "markdown" | "raw";

export type StreamOutput = {
	outputType: "stream";
	name: "stdout" | "stderr";
	text: string;
};

export type RichOutput = {
	outputType: "display_data" | "execute_result";
	executionCount?: number;
	textPlain?: string;
	textHtml?: string;
	textMarkdown?: string;
	imagePng?: string;
	imageJpeg?: string;
	imageSvg?: string;
};

export type ErrorOutput = {
	outputType: "error";
	ename: string;
	evalue: string;
	traceback: string[];
};

export type CellOutput = StreamOutput | RichOutput | ErrorOutput;

export type NotebookCell = {
	id: string;
	cellType: CellType;
	source: string;
	executionCount?: number;
	outputs: CellOutput[];
	/** Preserved raw nbformat cell metadata, attachments, and outputs for lossless round-trips. */
	metadata?: Record<string, unknown>;
	attachments?: Record<string, unknown>;
	rawOutputs?: unknown[];
};

export type NotebookFile = {
	nbformat: number;
	nbformatMinor: number;
	metadata: Record<string, unknown>;
	cells: NotebookCell[];
};

export const MAX_STREAM_CHARS = 64 * 1024;
export const MAX_IMAGE_BASE64_CHARS = 1500 * 1024;

/** Generates an nbformat 4.5-compatible cell id (1-64 chars, alphanumeric + _ -). */
export function newCellId(): string {
	const bytes = new Uint8Array(6);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Normalizes nbformat string-or-string[] fields into a single string. */
export function joinLines(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		return value.filter((v): v is string => typeof v === "string").join("");
	}
	return "";
}

/** Splits a string into nbformat's canonical line array (each line keeping its trailing \n except the last). */
export function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	const parts = text.split("\n");
	const lines: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const isLast = i === parts.length - 1;
		if (isLast) {
			if (parts[i].length > 0) lines.push(parts[i]);
		} else {
			lines.push(`${parts[i]}\n`);
		}
	}
	return lines;
}

/**
 * Applies terminal carriage-return overwrites (\r without \n) so tqdm and similar progress bars
 * collapse to the latest state on each line instead of growing unboundedly.
 */
export function applyCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	const normalized = text.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	return lines
		.map((line) => {
			if (!line.includes("\r")) return line;
			const segments = line.split("\r");
			let current = "";
			for (const seg of segments) {
				if (seg.length === 0) continue;
				current = seg.length >= current.length ? seg : seg + current.slice(seg.length);
			}
			return current;
		})
		.join("\n");
}

/** Bounds a text output to at most maxChars, keeping head and tail with an omission notice. */
export function boundText(text: string, maxChars: number = MAX_STREAM_CHARS): string {
	if (text.length <= maxChars) return text;
	const keepHead = Math.floor(maxChars * 0.35);
	const keepTail = Math.floor(maxChars * 0.6);
	const omitted = text.length - keepHead - keepTail;
	return `${text.slice(0, keepHead)}\n… [${omitted} characters omitted] …\n${text.slice(text.length - keepTail)}`;
}

/** Strips ANSI color/control escape sequences from tracebacks and stream text. */
export function stripAnsi(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI escape stripping
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

function parseRichData(data: Record<string, unknown>): Omit<RichOutput, "outputType" | "executionCount"> {
	const out: Omit<RichOutput, "outputType" | "executionCount"> = {};
	const textPlain = data["text/plain"];
	if (textPlain !== undefined) out.textPlain = boundText(joinLines(textPlain));
	const textHtml = data["text/html"];
	if (textHtml !== undefined) out.textHtml = boundText(joinLines(textHtml));
	const textMarkdown = data["text/markdown"];
	if (textMarkdown !== undefined) out.textMarkdown = boundText(joinLines(textMarkdown));
	const png = data["image/png"];
	if (png !== undefined) {
		const raw = joinLines(png).replace(/\s+/g, "");
		if (raw.length > 0 && raw.length <= MAX_IMAGE_BASE64_CHARS) out.imagePng = raw;
	}
	const jpeg = data["image/jpeg"];
	if (jpeg !== undefined) {
		const raw = joinLines(jpeg).replace(/\s+/g, "");
		if (raw.length > 0 && raw.length <= MAX_IMAGE_BASE64_CHARS) out.imageJpeg = raw;
	}
	const svg = data["image/svg+xml"];
	if (svg !== undefined) {
		const raw = joinLines(svg);
		if (raw.length > 0 && raw.length <= MAX_IMAGE_BASE64_CHARS) out.imageSvg = raw;
	}
	return out;
}

function parseOutput(raw: unknown): CellOutput | undefined {
	const obj = asRecord(raw);
	if (!obj) return undefined;
	const outputType = obj.output_type;
	if (outputType === "stream") {
		const name = obj.name === "stderr" ? "stderr" : "stdout";
		const text = boundText(applyCarriageReturns(joinLines(obj.text)));
		return { outputType: "stream", name, text };
	}
	if (outputType === "display_data" || outputType === "execute_result") {
		const data = asRecord(obj.data) ?? {};
		const rich = parseRichData(data);
		const executionCount = typeof obj.execution_count === "number" ? obj.execution_count : undefined;
		return {
			outputType,
			...(executionCount !== undefined ? { executionCount } : {}),
			...rich,
		};
	}
	if (outputType === "error") {
		const ename = typeof obj.ename === "string" ? obj.ename : "Error";
		const evalue = typeof obj.evalue === "string" ? obj.evalue : "";
		const traceback = Array.isArray(obj.traceback)
			? obj.traceback.filter((l): l is string => typeof l === "string").map(stripAnsi)
			: [];
		return { outputType: "error", ename, evalue, traceback };
	}
	return undefined;
}

/** Parses a .ipynb JSON string into a NotebookFile, preserving raw metadata/outputs for lossless writes. */
export function parseIpynb(raw: string): NotebookFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(`Invalid .ipynb JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	const root = asRecord(parsed);
	if (!root) throw new Error("Invalid .ipynb: root must be a JSON object");

	const nbformat = typeof root.nbformat === "number" ? root.nbformat : 4;
	if (nbformat < 4) {
		throw new Error(`Unsupported nbformat version ${nbformat}: nbformat 4 or newer is required`);
	}
	const nbformatMinor = typeof root.nbformat_minor === "number" ? root.nbformat_minor : 5;
	const metadata = asRecord(root.metadata) ?? {};
	const rawCells = Array.isArray(root.cells) ? root.cells : [];

	const seenIds = new Set<string>();
	const cells: NotebookCell[] = [];
	for (let i = 0; i < rawCells.length; i++) {
		const cellObj = asRecord(rawCells[i]);
		if (!cellObj) continue;
		const cellType: CellType =
			cellObj.cell_type === "markdown" || cellObj.cell_type === "raw" ? cellObj.cell_type : "code";
		let id = typeof cellObj.id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(cellObj.id) ? cellObj.id : `cell-${i}`;
		let suffix = 1;
		while (seenIds.has(id)) {
			id = `cell-${i}-${suffix++}`;
		}
		seenIds.add(id);

		const source = joinLines(cellObj.source);
		const executionCount =
			cellType === "code" && typeof cellObj.execution_count === "number" ? cellObj.execution_count : undefined;
		const rawOutputs = cellType === "code" && Array.isArray(cellObj.outputs) ? cellObj.outputs : undefined;
		const outputs: CellOutput[] = [];
		if (rawOutputs) {
			for (const item of rawOutputs) {
				const out = parseOutput(item);
				if (out) outputs.push(out);
			}
		}
		const cellMeta = asRecord(cellObj.metadata);
		const attachments = asRecord(cellObj.attachments);
		cells.push({
			id,
			cellType,
			source,
			...(executionCount !== undefined ? { executionCount } : {}),
			outputs,
			...(cellMeta !== undefined ? { metadata: cellMeta } : {}),
			...(attachments !== undefined ? { attachments } : {}),
			...(rawOutputs !== undefined ? { rawOutputs } : {}),
		});
	}

	return { nbformat, nbformatMinor, metadata, cells };
}

export function serializeOutput(output: CellOutput): Record<string, unknown> {
	if (output.outputType === "stream") {
		return {
			output_type: "stream",
			name: output.name,
			text: splitLines(output.text),
		};
	}
	if (output.outputType === "error") {
		return {
			output_type: "error",
			ename: output.ename,
			evalue: output.evalue,
			traceback: output.traceback,
		};
	}
	const data: Record<string, unknown> = {};
	if (output.textPlain !== undefined) data["text/plain"] = splitLines(output.textPlain);
	if (output.textHtml !== undefined) data["text/html"] = splitLines(output.textHtml);
	if (output.textMarkdown !== undefined) data["text/markdown"] = splitLines(output.textMarkdown);
	if (output.imagePng !== undefined) data["image/png"] = output.imagePng;
	if (output.imageJpeg !== undefined) data["image/jpeg"] = output.imageJpeg;
	if (output.imageSvg !== undefined) data["image/svg+xml"] = splitLines(output.imageSvg);

	if (output.outputType === "execute_result") {
		return {
			output_type: "execute_result",
			execution_count: output.executionCount ?? null,
			data,
			metadata: {},
		};
	}
	return {
		output_type: "display_data",
		data,
		metadata: {},
	};
}

/** Serializes a NotebookFile to clean nbformat 4.5 JSON, preserving raw metadata/attachments/outputs when present. */
export function serializeIpynb(file: NotebookFile): string {
	const json = {
		cells: file.cells.map((cell) => {
			if (cell.cellType === "code") {
				return {
					cell_type: "code",
					execution_count: cell.executionCount ?? null,
					id: cell.id,
					metadata: cell.metadata ?? {},
					outputs: cell.rawOutputs ?? cell.outputs.map(serializeOutput),
					source: splitLines(cell.source),
				};
			}
			return {
				cell_type: cell.cellType,
				id: cell.id,
				metadata: cell.metadata ?? {},
				...(cell.attachments !== undefined ? { attachments: cell.attachments } : {}),
				source: splitLines(cell.source),
			};
		}),
		metadata: file.metadata,
		nbformat: 4,
		nbformat_minor: 5,
	};
	return `${JSON.stringify(json, null, 1)}\n`;
}

/** Creates an empty nbformat 4.5 notebook with one blank code cell. */
export function emptyNotebookFile(): NotebookFile {
	return {
		nbformat: 4,
		nbformatMinor: 5,
		metadata: {
			kernelspec: {
				display_name: "Python 3",
				language: "python",
				name: "python3",
			},
			language_info: {
				name: "python",
			},
		},
		cells: [
			{
				id: newCellId(),
				cellType: "code",
				source: "",
				outputs: [],
			},
		],
	};
}

/** Merges a new stream chunk into an existing outputs array (coalescing adjacent same-stream outputs). */
export function appendOutput(outputs: CellOutput[], next: CellOutput): CellOutput[] {
	if (next.outputType === "stream" && outputs.length > 0) {
		const last = outputs[outputs.length - 1];
		if (last.outputType === "stream" && last.name === next.name) {
			const merged = boundText(applyCarriageReturns(last.text + next.text));
			return [...outputs.slice(0, -1), { ...last, text: merged }];
		}
	}
	return [...outputs, next];
}
