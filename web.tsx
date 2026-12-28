// The notebook kind on the page: embeds the real JupyterLab 4 UI on its own isolated loopback origin.
// Opens directly to the linked .ipynb file, or to the default JupyterLab Launcher when no file is linked.

import { Button, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	CodeIcon,
	ErrorLine,
	type ThingViewProps,
	thingPage,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { NotebookKind, NotebookView } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./notebook.module.css";

export default defineFacet((_host, self) => {
	thingPage(self, NotebookKind, {
		title: messages.message("kindTitle"),
		icon: CodeIcon,
		views: [
			{
				id: NotebookView,
				title: messages.message("view"),
				area: "main",
				component: NotebookScreen,
				read: ["config", "kernel", "fileSync"],
			},
		],
	});
	self.contribute(Translations, messages.translations);
});

function statusClass(status: string): string {
	switch (status) {
		case "idle":
			return styles.statusIdle;
		case "starting":
		case "busy":
			return styles.statusBusy;
		case "error":
			return styles.statusError;
		default:
			return styles.statusStopped;
	}
}

type SessionUrls = { docUrl: string; labUrl: string };

function NotebookScreen({ held }: ThingViewProps<typeof NotebookKind, ["config", "kernel", "fileSync"]>) {
	const { config, kernel, fileSync } = held.data;
	const write = held.can.write;
	const action = useAction(held);
	const { t } = useMessages(messages);

	const [mode, setMode] = useState<"doc" | "lab">(config.path ? "doc" : "lab");
	const [reloadKey, setReloadKey] = useState(0);
	const [urls, setUrls] = useState<SessionUrls | undefined>(undefined);
	const [pythonInput, setPythonInput] = useState(config.pythonPath ?? "");
	const openedKeyRef = useRef<string | undefined>(undefined);
	const requestSeqRef = useRef(0);

	useEffect(() => {
		if (config.pythonPath !== undefined) setPythonInput(config.pythonPath);
	}, [config.pythonPath]);

	const openLiveSession = useCallback(async () => {
		if (!write) return;
		const seq = ++requestSeqRef.current;
		const res = await action.run((ctx) => write.openSession(ctx));
		if (res.kind === "done" && requestSeqRef.current === seq) {
			setUrls({ docUrl: res.value.docUrl, labUrl: res.value.labUrl });
		}
	}, [write, action.run]);

	// Always obtain a fresh live JupyterLab URL on mount or when config changes.
	useEffect(() => {
		if (write === undefined) {
			setUrls(undefined);
			openedKeyRef.current = undefined;
			return;
		}
		const key = `${config.machine ?? ""}|${config.path ?? "__default__"}|${config.pythonPath ?? ""}`;
		if (openedKeyRef.current !== key) {
			openedKeyRef.current = key;
			setMode(config.path ? "doc" : "lab");
			void openLiveSession();
		}
	}, [write, config.machine, config.path, config.pythonPath, openLiveSession]);

	// Clear stale iframe URLs if the kernel stops or errors externally.
	useEffect(() => {
		if (kernel.status === "stopped" || kernel.status === "error") {
			setUrls(undefined);
		}
	}, [kernel.status]);

	const activeUrl =
		write === undefined
			? undefined
			: mode === "lab"
				? (urls?.labUrl ?? urls?.docUrl)
				: (urls?.docUrl ?? urls?.labUrl);

	return (
		<div className={styles.root}>
			<div className={styles.toolbar}>
				<div className={styles.toolbarMeta}>
					<span data-notebook-path className={styles.pathBadge}>
						{config.path ?? t("defaultTitle")}
					</span>
					<span
						data-kernel-status={kernel.status}
						className={`${styles.statusPill} ${statusClass(kernel.status)}`}
					>
						{kernel.status}
					</span>
				</div>
				<div className={styles.toolbarActions}>
					{activeUrl !== undefined && (
						<>
							{config.path !== undefined && (
								<>
									<Button data-mode-doc onClick={() => setMode("doc")} disabled={mode === "doc"}>
										{t("modeNotebook")}
									</Button>
									<Button data-mode-lab onClick={() => setMode("lab")} disabled={mode === "lab"}>
										{t("modeLab")}
									</Button>
								</>
							)}
							<Button
								data-notebook-reload
								pending={action.pending}
								onClick={() => {
									setReloadKey((k) => k + 1);
									void openLiveSession();
								}}
							>
								{t("reload")}
							</Button>
							<a className={styles.externalLink} href={activeUrl} target="_blank" rel="noreferrer">
								{t("openExternal")}
							</a>
						</>
					)}
					{write !== undefined && activeUrl === undefined && (
						<Button
							data-start-jupyter
							pending={action.pending || kernel.status === "starting"}
							onClick={() => void openLiveSession()}
						>
							{kernel.status === "starting" || action.pending ? t("startingServer") : t("startServer")}
						</Button>
					)}
				</div>
			</div>

			{(kernel.error !== undefined || fileSync.error !== undefined || action.error !== undefined) && (
				<div className={styles.errorWrap}>
					{kernel.error !== undefined && <ErrorLine text={kernel.error} />}
					{fileSync.error !== undefined && <ErrorLine text={fileSync.error} />}
					<ErrorLine text={action.error} />
				</div>
			)}

			{activeUrl !== undefined ? (
				<div className={styles.frameWrap}>
					<iframe
						key={`${mode}-${reloadKey}`}
						data-jupyter-frame
						className={styles.labFrame}
						src={activeUrl}
						title={config.path ?? t("defaultTitle")}
						allow="clipboard-read; clipboard-write"
					/>
				</div>
			) : (
				<div className={styles.centerBox}>
					<Text>
						{write === undefined
							? t("readOnlyNotice")
							: kernel.status === "starting" || action.pending
								? t("startingServer")
								: t("stoppedNotice")}
					</Text>
					{write !== undefined && (kernel.status === "error" || action.error !== undefined) && (
						<>
							<Text>{t("pythonFallbackLabel")}</Text>
							<div className={styles.pythonRow}>
								<input
									data-python-fallback-input
									className={styles.textInput}
									value={pythonInput}
									onChange={(e) => setPythonInput(e.target.value)}
									placeholder="~/.venv/bin/python"
									onKeyDown={(e) => {
										if (e.key === "Enter" && pythonInput.trim()) {
											void action.run((ctx) => write.configure({ pythonPath: pythonInput.trim() }, ctx));
										}
									}}
								/>
								<Button
									data-python-fallback-save
									disabled={!pythonInput.trim() || action.pending}
									onClick={() =>
										void action.run((ctx) => write.configure({ pythonPath: pythonInput.trim() }, ctx))
									}
								>
									{t("saveAndStart")}
								</Button>
							</div>
						</>
					)}
				</div>
			)}
		</div>
	);
}
