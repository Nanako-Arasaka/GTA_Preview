#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
project_root="$(cd -- "$script_dir/.." && pwd -P)"
python_bin="${GTA_EDGE_PYTHON:-}"
if [[ -z "$python_bin" ]]; then
    python_bin="$(command -v python3.12 || command -v python3.11 || command -v python3)"
fi
export PYTHONPATH="$project_root${PYTHONPATH:+:$PYTHONPATH}"
exec "$python_bin" -m chase.edge_model "$@"
