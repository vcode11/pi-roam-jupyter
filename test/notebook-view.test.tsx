// Page tests for jupyter.notebooks.notebook: verifies openSession on mount,
// Notebook/Lab mode switching, hiding the iframe for Read-only Viewers, and revoking all ticks.

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, standIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import {
	type FileSyncStateRecord,
	type KernelStateRecord,
	type NotebookCellRecord,
	type NotebookConfigRecord,
	NotebookKind,
	NotebookView,
} from "../contract.ts";
import notebookWeb from "../web.tsx";

const pi = ids.workspace("pi");
const nbThing = ids.thing("nb1", NotebookKind);

function Page() {
	return <PageView current page={usePageView()} />;
}

let page: PageStandIns;

beforeEach(async () => {
	const config = standInValue<NotebookConfigRecord>({ path: "/project/train.ipynb" });
	const cells = standInValue<NotebookCellRecord[]>([
		{ id: "c1", cellType: "code", source: "print('hello')", outputs: [], running: false },
	]);
	const kernel = standInValue<KernelStateRecord>({
		status: "idle",
		pythonPath: "/project/.venv/bin/python",
	});
	const fileSync = standInValue<FileSyncStateRecord>({ synced: true });

	page = await pageStandIns(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				things: [{ thing: nbThing, kind: NotebookKind.name, name: "Training", ticks: ["read", "write"] }],
			},
			serve: [
				standIn(NotebookKind, ({ self }) => ({
					config: () => config.watch(self),
					cells: () => cells.watch(self),
					kernel: () => kernel.watch(self),
					fileSync: () => fileSync.watch(self),
					readSnapshot: async () => ({
						config: config.value,
						cells: cells.value,
						kernel: kernel.value,
						fileSync: fileSync.value,
					}),
					configure: async () => null,
					openSession: async () => ({
						docUrl: "http://127.0.0.1:8888/doc/tree/train.ipynb?token=abc",
						labUrl: "http://127.0.0.1:8888/lab/tree/train.ipynb?token=abc",
						pythonPath: "/project/.venv/bin/python",
					}),
					reload: async () => null,
					editCell: async () => null,
					insertCell: async () => ({ cellId: "c2" }),
					deleteCell: async () => null,
					runCell: async () => ({ status: "ok" as const, executionCount: 1, outputs: [] }),
					interrupt: async () => null,
					restartKernel: async () => null,
				})),
			],
			builtIns: ["things", "transcript", "mentions", "preferences"],
			facets: [{ name: "jupyter.notebooks", facet: notebookWeb }],
			address: `/w/${pi}/t/${nbThing}?view=${NotebookView}`,
		},
		context,
	);
	page.render(<Page />);
});

afterEach(() => page.close(context));

it("calls openSession, switches Notebook/Lab mode, and hides iframe on Read-only downgrade", async () => {
	await page.screen.findByText("/project/train.ipynb");
	await waitFor(() => {
		const frame = document.querySelector("[data-jupyter-frame]") as HTMLIFrameElement | null;
		assert.ok(frame !== null);
		assert.equal(frame.getAttribute("src"), "http://127.0.0.1:8888/doc/tree/train.ipynb?token=abc");
	});

	const labBtn = document.querySelector("[data-mode-lab]") as HTMLButtonElement | null;
	assert.ok(labBtn);
	await page.user.click(labBtn);

	await waitFor(() => {
		const updated = document.querySelector("[data-jupyter-frame]") as HTMLIFrameElement | null;
		assert.equal(updated?.getAttribute("src"), "http://127.0.0.1:8888/lab/tree/train.ipynb?token=abc");
	});

	// Downgrade to Read alone: privileged JupyterLab iframe must disappear.
	page.behavior.setTicks(nbThing, ["read"]);
	await waitFor(() => assert.ok(document.querySelector("[data-jupyter-frame]") === null));

	// Revoke all ticks: view disappears.
	page.behavior.setTicks(nbThing, []);
	await waitFor(() => assert.ok(page.screen.queryByText("/project/train.ipynb") === null));
	assert.deepEqual(page.errors, []);
});
