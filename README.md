# rtx-vsr-linux

Real-time NVIDIA RTX Video Super Resolution (VSR) on Linux — the missing piece
between Windows Chrome's "it just works" AI video upscaling and our desktop.

Windows ships the VSR model *inside the driver* and Chromium toggles it with a
single vendor GUID call. On Linux neither exists, so this project does in user
space what the Windows driver does internally: take decoded frames (already on
the GPU), run NVIDIA's official VSR model via the **VFX SDK** (`nvvfx`), and
hand the upscaled frame back to the player/compositor.

## VSR Linux for Chromium

The extension uses NVIDIA Video Super Resolution on decoded frames that
Chromium can read from the video on the page. The original player handles
audio and playback controls. Frame data stays between the extension and the
local service.

Requires Chromium 148 or later, Python 3.11, and an NVIDIA GPU with a
driver compatible with the VFX SDK.

```bash
python3.11 -m venv .venv
.venv/bin/python -m pip install -r requirements-live.txt
./install/install-systemd.sh
```

With `uv`, use `uv venv --python 3.11 .venv` followed by
`uv pip install --python .venv/bin/python -r requirements-live.txt`.

1. In `chrome://extensions`, enable **Developer mode**, choose **Load
   unpacked**, and select the `extension` directory.
2. Open **VSR Linux** from the toolbar and click **Attiva** (Enable).
   The **1.5×** and **2×** scales accept source video up to 720p. Select
   **2K (1440p)** for sources up to 1080p. A 1920×1080 source becomes
   2560×1440, and wider sources keep their aspect ratio.
3. The toolbar's **ON** badge and the **VSR** logo on the video indicate
   that processed frames are visible. You can change NVIDIA quality
   and scale from the popup during playback.

The service listens on `127.0.0.1` and checks that the request has the
expected Chromium extension origin. It derives the extension ID from the
`extension` directory. If you load it from a different path, set
`RTX_VSR_EXTENSION_ID` in
`${XDG_CONFIG_HOME:-$HOME/.config}/rtx-vsr-linux/environment` to the ID
listed in `chrome://extensions`. Setup requires no token.

The installer enables the user socket `rtx-vsr.socket`. Systemd starts
`rtx-vsr.service` when a client connects, and the service loads NVIDIA
VSR when an authorized frame is ready. After three seconds without frame
work, the service exits and releases its CUDA context and VRAM. This also
happens when playback is paused or the last active tab is closed.

Use `systemctl --user status rtx-vsr.socket rtx-vsr.service` to check the
socket and process. For a foreground session, stop the socket and run
`./install/run-live.sh`.

The direct path transfers frame buffers through an extension page and
draws NV12 with WebGL when available. If the direct channel is unavailable,
the extension sends frames through its service worker. It can process
video at up to 60 fps, depending on Chromium and the GPU.

The first frame after startup or a resolution or quality change may take longer
while the model loads. The extension shows the original video and reports
the reason if the video is protected or the service is unavailable.
For a cross-origin iframe, Chromium asks for permission on the detected
player origin when you click **Attiva**. If the popup closes after you
grant access, reopen it and click **Attiva** again. Fullscreen works
with players that fullscreen a container, as YouTube normally does.

## Status

- [x] Design doc — [`docs/DESIGN.md`](docs/DESIGN.md) (how Windows works, why
  Linux lacks it, architecture options A–D, milestones)
- [x] **M1** — Spike: `nvidia-vfx` runs on consumer RTX 4090. Results in
      [`spike/results_m1.txt`](spike/results_m1.txt): LOW 720p→1440p **0.5 ms/f**,
      ULTRA 1080p→4K **3.1 ms/f** (~330 fps), ~0.2–0.6 GB VRAM, correctness
      verified (per-mode outputs differ). No NGC key needed; deps are pip-only.
- [x] **M1.5** — End-to-end pipeline probe: real decode→VSR→encode runs
      faster than real-time. GPU-resident AI path is **0.63 ms/frame**; full
      NVDEC+AI+NVENC production estimate **6.6–11.6 ms/frame = 2.5–5× headroom**
      at 30 fps. Latency not perceivable. A/B visual confirms genuine upscaling.
      Results in [`spike/results_m1_5.txt`](spike/results_m1_5.txt).
- [x] **Hardware gate** — [`install/check_gpu.py`](install/check_gpu.py): RTX 4090
      blessed target; Turing (20xx) flagged experimental w/ opt-in; pre-Turing
      refused. See [Hardware](#hardware).
- [x] **Proxy core** — [`proxy/vsr_proxy.py`](proxy/vsr_proxy.py): local HTTP
      transform service. `GET /upscale` (file source), `POST /transform` (raw
      segment bytes — the browser-as-fetcher path, see DESIGN §9d), `/health`,
      demo page. decode → VSR → H.264, GPU-serialized, DLPack-safe.
- [x] **VRAM auto-downshift** — proxy picks the highest quality mode that fits
      *live* free VRAM (ULTRA→HIGH→MEDIUM→LOW) so it coexists with a local LLM
      instead of failing; `?strict=1` for exact-mode-or-503. DESIGN §9b.
- [x] **Resolution policy** — output capped at 1440p (`--max-out`); sources
      already ≥ cap pass through with zero GPU work/VRAM. DESIGN §9c.
- [x] **Browser extension** — sends decoded frames to the local NVIDIA VFX
      service through `POST /frame`. See the Chromium setup above.
- [ ] **M2** — GStreamer element (refreshed fork of `gst-nvmaxine`) → VLC + CLI
- [ ] **M3** — mpv filter with keybind toggle (`--hwdec=nvidia`, zero-copy)
- [ ] **M4** — Chromium compositor patch: post-decode hook, DMA-BUF↔CUDA
      interop, feature flag (the real "Chrome on Linux" goal)
- [ ] **M5** — Upstream PR / distro fork patches + CI

## Why this is feasible (TL;DR)

1. Chromium's entire Windows integration is ~40 lines calling a private
   `ID3D11VideoContext::VideoProcessorSetStreamExtension` GUID — the model runs
   in the driver, frames never leave the GPU.
2. That D3D11 video path doesn't exist on Linux (DXVK's is rudimentary and has
   nowhere to forward the GUID).
3. But NVIDIA ships the same VSR model as a user-space library for Linux:
   the **VFX SDK** (`nvvfx`), with Python bindings on PyPI
   (`pip install nvidia-vfx`). Driver requirement 570.190+/580.82+/590.44+.
4. So we write the plumbing (frame import → model → frame export) that the
   Windows driver did for free. Every primitive has in-tree precedent in
   Chromium; no reverse engineering needed on the happy path.

## Hardware

**Blessed target: RTX 4090 (sm_89, Ada).** That is what this project is built
and tested against — treat it as the reference. The proxy gates on a hardware
check at install/startup (`install/check_gpu.py`, exit code + JSON verdict):

| Tier | Cards | Verdict | Notes |
|------|-------|---------|-------|
| **Supported** | RTX 30xx (Ampere, sm_8x) and newer — incl. 4090 | `supported` (exit 0) | Blessed path. Official VFX support is Ampere+. |
| **Experimental** | Turing — RTX 20xx (sm_75), e.g. 2060 | `experimental` (exit 10) | VSR *runs* but these cards are thermally constrained and get hot under sustained load. Requires explicit opt-in (`--i-know-what-im-doing`). |
| **Unsupported** | Pre-Turing, no NVIDIA GPU, or driver below minimum | `unsupported` (exit 20) | Refused with a clear message. |

Driver requirement: **≥ 570.190 / 580.82 / 590.44** (we run 595.84). The
check reads this from `nvidia-smi` and warns if the driver is too old.

> **Why not just say "any NVIDIA card"?** Official VFX support starts at
> Ampere (RTX 30xx). Turing works but is a thermal gamble, and anything older
> lacks the Tensor Core features the model relies on. We'd rather be explicit
> than have someone's 2060 cook itself and blame us.

## Quickstart (spike)

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt      # nvidia-vfx, cupy, PyAV (all YT codecs), etc.
source spike/env.sh                  # points CUDA_PATH/LD_LIBRARY_PATH at pip deps
.venv/bin/python spike/bench_vsr.py            # GPU 0
.venv/bin/python spike/bench_vsr.py 1          # GPU 1
```

Requires: NVIDIA driver ≥ 570.190 (Linux), RTX GPU with Tensor Cores.
Tested target: 2× RTX 4090, driver 595.84, CUDA 13.2.

**Every YouTube stream type is supported** — the proxy decodes via PyAV
(FFmpeg), not just MP4: H.264/MP4, VP9/WebM, and AV1 all upscale (verified
through the live `/transform` endpoint). Output is always H.264 (what browsers
play back best); sources already ≥ 1440p pass through untouched.

## Licensing

Our code: **MIT** (see [LICENSE](LICENSE)).
The VFX SDK and its models are NVIDIA-proprietary (NGC license) and are
**not redistributable** — this repo contains only glue code plus install
scripts that fetch the SDK. Same pattern as `gst-nvmaxine` (LGPL plugin
linking a proprietary library).

## Layout

```
docs/DESIGN.md        full design doc (architecture, risks, references)
proxy/vsr_proxy.py    local HTTP transform service (route B core)
spike/                M1/M1.5 benchmark harness + probes
gstreamer/            M2 GStreamer element
mpv/                  M3 mpv filter
chromium/             M4 compositor patch + interop prototype
install/              SDK fetch scripts, driver checks
```
