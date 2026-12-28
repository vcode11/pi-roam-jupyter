// The plugin's texts people read: kind/view titles, tick labels, and UI actions.

import { notebooksPlugin } from "./plugin.ts";

export const messages = notebooksPlugin.messages({
	en: {
		kindTitle: "Notebook",
		view: "Notebook",
		tickRead: "Read",
		tickWrite: "Edit & run",
		modeNotebook: "Notebook",
		modeLab: "Lab",
		reload: "Reload",
		openExternal: "Open in browser",
		startServer: "Start JupyterLab",
		startingServer: "Starting JupyterLab…",
		defaultTitle: "JupyterLab",
		pythonFallbackLabel: "Python executable with jupyterlab (supports ~/ paths)",
		saveAndStart: "Save & start",
		readOnlyNotice: "Read-only access: ask an Editor or Participant to open JupyterLab.",
		stoppedNotice: "JupyterLab is not running for this notebook.",
	},
	de: {
		kindTitle: "Notebook",
		view: "Notebook",
		tickRead: "Lesen",
		tickWrite: "Bearbeiten & ausführen",
		modeNotebook: "Notebook",
		modeLab: "Lab",
		reload: "Neu laden",
		openExternal: "Im Browser öffnen",
		startServer: "JupyterLab starten",
		startingServer: "JupyterLab wird gestartet…",
		defaultTitle: "JupyterLab",
		pythonFallbackLabel: "Python-Pfad mit jupyterlab (unterstützt ~/ Pfade)",
		saveAndStart: "Speichern & starten",
		readOnlyNotice: "Nur Lesezugriff: Bitte einen Editor oder Teilnehmer, JupyterLab zu öffnen.",
		stoppedNotice: "JupyterLab läuft für dieses Notebook nicht.",
	},
});
