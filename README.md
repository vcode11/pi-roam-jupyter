# Jupyter Notebook

Interactive Jupyter notebooks (`.ipynb`) for Pi Roam. This plugin embeds JupyterLab 4 in a Pi Roam pane and gives agents tools to read, edit, and run cells.

## Features

- **JupyterLab 4 UI**: Opens a linked `.ipynb` file directly in Notebook mode or full Lab mode. When no file is linked, opens the default JupyterLab Launcher and file browser.
- **Separate loopback origin**: Runs JupyterLab on its own local port (`http://127.0.0.1:<port>`) instead of Pi Roam's origin. This keeps Pi Roam's `localStorage` sign-in token isolated from notebook JavaScript.
- **Shared kernel and lossless `.ipynb` edits**: People and agents share the same `jupyter-server` kernel. Agent edits read the latest `.ipynb` file from disk and keep cell metadata, attachments, and outputs intact.
- **Agent tools (`jupyter__notebooks__notebook`)**: `make`, `list_cells`, `read_cell`, `read_output_image`, `edit_cell`, `insert_cell`, `delete_cell`, `run_cell`, `interrupt`, `restart_kernel`, and `reload`. Also supports `@` mention summaries.
- **Access control**: Checks Pi Roam `Read` and `Write` ticks and `pi.environments` machine permissions (`Use` for people, `Work` for agents). Read-only viewers cannot open the JupyterLab iframe or run code.

## Requirements

Install `jupyterlab` in your Python environment (for example, your project `.venv`):

```sh
pip install jupyterlab
# or
uv add jupyterlab
```

The plugin searches for a Python environment in this order:

1. The notebook's configured `pythonPath` (supports `~/` paths such as `~/.ml/bin/python`).
2. A `.venv` or `venv` directory walking upward from the notebook folder (or the session's working folder when unlinked).
3. `~/.config/pi/jupyter.notebooks.json` (read live on each start, no Pi Roam restart needed):

```json
{
  "pythonPath": "~/.ml/bin/python"
}
```

4. The `PI_JUPYTER_PYTHON` environment variable (supports `~/` paths).
5. `python3` on `PATH`.

If startup fails because `jupyterlab` is missing, the pane shows an inline Python path input so you can pick a custom environment.

## Install in Pi Roam

Install from GitHub:

```sh
pi-roam plugin install git:https://github.com/vcode11/pi-roam-jupyter
```

Or install from a local clone:

```sh
pi-roam plugin install /path/to/pi-roam-jupyter
```

## Limits and security notes

- **This device only**: Supports notebooks on `This device` (`pi.environments.this-device`). Remote SSH and Radius machines are not supported yet.
- **Local browser access**: The embedded iframe connects to `127.0.0.1:<port>`, so it works only when your browser runs on the same machine as Pi Roam.
- **Save before agent edits**: Save your notebook (`Cmd+S` / `Ctrl+S`) in JupyterLab before asking an agent to edit or run cells. Unsaved changes in the JupyterLab browser tab are not visible on disk until saved.
- **Local OS user**: Kernels run as the same operating-system user as Pi Roam and inherit the local environment. JupyterLab's built-in terminal is disabled (`--ServerApp.terminals_enabled=False`), and idle servers shut down after 1 hour.
- **Open in browser**: Clicking **Open in browser** opens a URL that includes the server token, which your browser saves in its history.

## Development

Requires Node.js `>=26.15.1` (matching `@earendil-works/pi-roam`).

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

## License

MIT — see [LICENSE](./LICENSE).
