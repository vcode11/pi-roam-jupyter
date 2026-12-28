import assert from "node:assert/strict";
import { it } from "node:test";
import {
	appendOutput,
	applyCarriageReturns,
	boundText,
	emptyNotebookFile,
	parseIpynb,
	serializeIpynb,
	stripAnsi,
} from "../nbformat.ts";

it("parses and round-trips nbformat 4.5 notebooks with stable cell ids", () => {
	const raw = JSON.stringify({
		nbformat: 4,
		nbformat_minor: 5,
		metadata: { kernelspec: { name: "python3", display_name: "Python 3" } },
		cells: [
			{ cell_type: "markdown", id: "md-1", metadata: {}, source: ["# Title\n", "\n", "Body"] },
			{
				cell_type: "code",
				id: "code-1",
				execution_count: 3,
				metadata: {},
				source: ["x = 1 + 1\n", "print(x)"],
				outputs: [
					{ output_type: "stream", name: "stdout", text: ["2\n"] },
					{
						output_type: "execute_result",
						execution_count: 3,
						data: { "text/plain": ["2"] },
						metadata: {},
					},
				],
			},
		],
	});

	const parsed = parseIpynb(raw);
	assert.equal(parsed.cells.length, 2);
	assert.equal(parsed.cells[0]?.id, "md-1");
	assert.equal(parsed.cells[0]?.source, "# Title\n\nBody");
	assert.equal(parsed.cells[1]?.id, "code-1");
	assert.equal(parsed.cells[1]?.executionCount, 3);
	assert.equal(parsed.cells[1]?.outputs.length, 2);

	const reparsed = parseIpynb(serializeIpynb(parsed));
	assert.deepEqual(reparsed.cells, parsed.cells);
});

it("assigns deterministic unique ids to nbformat 4.4 cells missing ids", () => {
	const raw = JSON.stringify({
		nbformat: 4,
		nbformat_minor: 4,
		metadata: {},
		cells: [
			{ cell_type: "code", source: "a = 1", outputs: [] },
			{ cell_type: "code", source: "b = 2", outputs: [] },
		],
	});
	const first = parseIpynb(raw);
	const second = parseIpynb(raw);
	assert.equal(first.cells.length, 2);
	assert.notEqual(first.cells[0]?.id, first.cells[1]?.id);
	assert.equal(first.cells[0]?.id, second.cells[0]?.id);
	assert.equal(first.cells[1]?.id, second.cells[1]?.id);
	assert.match(first.cells[0]?.id ?? "", /^[a-zA-Z0-9_-]{1,64}$/);
});

it("collapses carriage-return progress bars cleanly", () => {
	const raw = "0% [   ]\r50% [== ]\r100%[===]\nDone\n";
	assert.equal(applyCarriageReturns(raw), "100%[===]\nDone\n");
});

it("coalesces adjacent stream outputs of the same stream", () => {
	let outputs = appendOutput([], { outputType: "stream", name: "stdout", text: "line 1\n" });
	outputs = appendOutput(outputs, { outputType: "stream", name: "stdout", text: "line 2\n" });
	outputs = appendOutput(outputs, { outputType: "stream", name: "stderr", text: "warn\n" });
	assert.equal(outputs.length, 2);
	assert.equal(outputs[0]?.outputType === "stream" ? outputs[0].text : "", "line 1\nline 2\n");
	assert.equal(outputs[1]?.outputType === "stream" ? outputs[1].name : "", "stderr");
});

it("bounds oversized text and strips ANSI escape sequences", () => {
	const big = "a".repeat(2000);
	const bounded = boundText(big, 500);
	assert.ok(bounded.length < 600);
	assert.ok(bounded.includes("characters omitted"));
	assert.equal(stripAnsi("\x1b[31mValueError\x1b[0m: bad"), "ValueError: bad");
	assert.equal(emptyNotebookFile().cells.length, 1);
});
