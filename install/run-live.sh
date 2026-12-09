#!/usr/bin/env bash
set -euo pipefail

script="$(readlink -f -- "${BASH_SOURCE[0]}")"
root="$(cd -- "$(dirname -- "$script")/.." && pwd)"
python="$root/.venv/bin/python"
if [[ ! -x "$python" ]]; then
    echo "Crea prima .venv e installa requirements-live.txt (vedi README.md)." >&2
    exit 1
fi

site="$("$python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')"
export CUDA_PATH="$site/nvidia/cuda_runtime"
export LD_LIBRARY_PATH="$site/nvidia/cuda_nvrtc/lib:$site/nvidia/cuda_runtime/lib:$site/nvidia/curand/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$python" "$root/proxy/vsr_frames.py" "$@"
