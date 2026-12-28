# Changelog

## [0.1.0]

- Added `jupyter.notebooks` (`Jupyter Notebook`) plugin for Pi Roam.
- Embedded JupyterLab 4 on an isolated loopback origin with Notebook and Lab mode switching.
- Opened the default JupyterLab Launcher when no `.ipynb` file is linked.
- Added lossless `nbformat` v4.5 `.ipynb` reading and writing with stable cell IDs.
- Added agent tools (`make`, `list_cells`, `read_cell`, `read_output_image`, `edit_cell`, `insert_cell`, `delete_cell`, `run_cell`, `interrupt`, `restart_kernel`, `reload`) and `@` mention summaries.
- Added Pi Roam `Read`/`Write` tick checks and `pi.environments` machine permission checks.
