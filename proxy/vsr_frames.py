"""Loopback frame service for the Chromium extension."""

import argparse
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from math import floor
import os
from pathlib import Path
import re
import socket
from threading import BoundedSemaphore, Lock
from time import perf_counter
from urllib.parse import parse_qs, urlsplit

MAX_WIDTH = 1920
MAX_HEIGHT = 1080
MAX_HEIGHT_FIXED_SCALE = 720
SCALE_2K = "1440p"
QUALITIES = (1, 2, 3, 4)
SCALES = (1.5, 2.0, SCALE_2K)
INPUT_FORMATS = ("rgba", "i420", "nv12")
COLOR_MATRICES = ("bt709", "bt601")
FRAME_ADDRESS = ("127.0.0.1", 8730)
IDLE_SECONDS = 3
LOG = logging.getLogger(__name__)


class VsrUnavailable(RuntimeError):
    """The original video should be shown until GPU processing is available."""


@dataclass(frozen=True)
class FrameSettings:
    width: int
    height: int
    quality: int
    scale: float | str

    @classmethod
    def from_query(cls, query):
        values = parse_qs(query)
        scale = values["scale"][0]
        settings = cls(int(values["width"][0]), int(values["height"][0]),
                       int(values["quality"][0]), scale if scale == SCALE_2K else float(scale))
        max_height = MAX_HEIGHT if settings.scale == SCALE_2K else MAX_HEIGHT_FIXED_SCALE
        if not (16 <= settings.width <= MAX_WIDTH and 16 <= settings.height <= max_height):
            raise ValueError("Risoluzione sorgente fuori dall'intervallo supportato.")
        if settings.quality not in QUALITIES or settings.scale not in SCALES:
            raise ValueError("Qualità o scala non supportata.")
        return settings

    def byte_count(self, input_format):
        area = self.width * self.height
        if input_format == "rgba":
            return area * 4
        if self.width % 2 or self.height % 2:
            raise ValueError("Le dimensioni del fotogramma YUV devono essere pari.")
        return area * 3 // 2

    @property
    def output_size(self):
        factor = min(4, 2560 / self.width, 1440 / self.height) if self.scale == SCALE_2K else self.scale
        return floor(self.width * factor + 0.5), floor(self.height * factor + 0.5)


class NvidiaFrames:
    """Own the CUDA device and the current VFX effect on one worker thread."""

    def __init__(self, gpu):
        import cupy
        import numpy
        from nvvfx import VideoSuperRes

        self.cp = cupy
        self.np = numpy
        self.effect_type = VideoSuperRes
        self.device = cupy.cuda.Device(gpu)
        with self.device:
            self.name = cupy.cuda.runtime.getDeviceProperties(gpu)["name"].decode()
        self.effect = None
        self.settings = None
        self.context_error = False
        self.unpack = cupy.ElementwiseKernel(
            "raw uint8 rgba, int32 area", "float32 rgb",
            "rgb = rgba[4 * (i % area) + i / area] * (1.0f / 255.0f);", "vsr_unpack_rgba")
        self.unpack_yuv = cupy.ElementwiseKernel(
            """raw uint8 yuv, int32 width, int32 area, bool interleaved,
               float32 luma_offset, float32 luma_scale, float32 chroma_scale,
               float32 kr, float32 kb""", "float32 rgb",
            """
            int pixel = i % area;
            int sample = (pixel / width / 2) * (width / 2) + (pixel % width) / 2;
            int u_index = interleaved ? area + 2 * sample : area + sample;
            int v_index = interleaved ? u_index + 1 : u_index + area / 4;
            float y = (yuv[pixel] - luma_offset) * luma_scale;
            float u = (yuv[u_index] - 128.0f) * chroma_scale;
            float v = (yuv[v_index] - 128.0f) * chroma_scale;
            float red_delta = 2.0f * (1.0f - kr) * v;
            float blue_delta = 2.0f * (1.0f - kb) * u;
            float value = y;
            if (i < area) value += red_delta;
            else if (i < 2 * area) value -= (kr * red_delta + kb * blue_delta) / (1.0f - kr - kb);
            else value += blue_delta;
            rgb = fminf(1.0f, fmaxf(0.0f, value));
            """, "vsr_unpack_yuv420")
        self.pack = cupy.ElementwiseKernel(
            "raw float32 rgb, int32 area", "uint8 rgba",
            """int channel = i % 4;
               rgba = channel == 3 ? 255 :
                   (unsigned char) fminf(255.0f, fmaxf(0.0f, rgb[channel * area + i / 4] * 255.0f + 0.5f));""",
            "vsr_pack_rgba")
        # Full-range BT.709 with a 2×2 chroma average. Repeat the edge pixel on odd frame sizes.
        self.pack_nv12 = cupy.ElementwiseKernel(
            "raw float32 rgb, int32 width, int32 height", "uint8 yuv",
            """
            int area = width * height;
            float value;
            if (i < area) {
                value = (0.2126f * rgb[i] + 0.7152f * rgb[area + i]
                         + 0.0722f * rgb[2 * area + i]) * 255.0f;
            } else {
                int chroma_width = (width + 1) / 2;
                int component = (i - area) % 2;
                int sample = (i - area) / 2;
                int x0 = 2 * (sample % chroma_width);
                int y0 = 2 * (sample / chroma_width);
                int x1 = min(x0 + 1, width - 1);
                int y1 = min(y0 + 1, height - 1);
                int a = y0 * width + x0, b = y0 * width + x1;
                int c = y1 * width + x0, d = y1 * width + x1;
                float r = (rgb[a] + rgb[b] + rgb[c] + rgb[d]) * 0.25f;
                float g = (rgb[area + a] + rgb[area + b] + rgb[area + c] + rgb[area + d]) * 0.25f;
                float b_blue = (rgb[2 * area + a] + rgb[2 * area + b] +
                                rgb[2 * area + c] + rgb[2 * area + d]) * 0.25f;
                float luminance = 0.2126f * r + 0.7152f * g + 0.0722f * b_blue;
                value = 128.0f + 255.0f * (component ? (r - luminance) / 1.5748f
                                                      : (b_blue - luminance) / 1.8556f);
            }
            yuv = (unsigned char) fminf(255.0f, fmaxf(0.0f, value + 0.5f));
            """, "vsr_pack_nv12")

    def process(self, pixels, settings, output_format="rgba", input_format="rgba",
                matrix="bt709", full_range=False):
        if self.context_error:
            raise VsrUnavailable("La GPU non risponde. Riavvia il servizio locale.")
        cp = self.cp
        height, width = settings.height, settings.width
        out_width, out_height = settings.output_size
        with self.device:
            try:
                if self.settings != settings:
                    self.effect = self.settings = None
                    cp.get_default_memory_pool().free_all_blocks()
                    free, _ = cp.cuda.runtime.memGetInfo()
                    if free < 256 * 1024 ** 2:
                        raise VsrUnavailable("VRAM insufficiente per avviare il modello NVIDIA.")
                    effect = self.effect_type(
                        quality=self.effect_type.QualityLevel(settings.quality), device=self.device.id)
                    effect.output_width, effect.output_height = out_width, out_height
                    effect.load()
                    self.effect, self.settings = effect, settings

                area = width * height
                source = cp.asarray(self.np.frombuffer(pixels, dtype=self.np.uint8))
                if input_format == "rgba":
                    rgb = self.unpack(source, area, size=3 * area)
                else:
                    kr, kb = (0.2126, 0.0722) if matrix == "bt709" else (0.299, 0.114)
                    offset, luma, chroma = (0, 255, 255) if full_range else (16, 219, 224)
                    rgb = self.unpack_yuv(source, width, area, input_format == "nv12", offset,
                                          1 / luma, 1 / chroma, kr, kb, size=3 * area)
                result = self.effect.run(rgb.reshape(3, height, width))
                # The result owns the DLPack buffer. Keep it alive until the synchronous host copy.
                image = cp.from_dlpack(result.image)
                if image.shape != (3, out_height, out_width):
                    raise RuntimeError(f"Dimensioni NVIDIA inattese: {image.shape}")
                area = out_width * out_height
                rgb_output = cp.ascontiguousarray(image)
                if output_format == "nv12":
                    chroma = 2 * ((out_width + 1) // 2) * ((out_height + 1) // 2)
                    out = self.pack_nv12(rgb_output, out_width, out_height, size=area + chroma)
                else:
                    out = self.pack(rgb_output, area, size=4 * area)
                data = memoryview(out.get())
                del rgb_output
                del image, result
            except VsrUnavailable:
                raise
            except Exception as error:
                self.effect = self.settings = None
                reason = str(error).lower()
                if "illegal memory access" in reason:
                    self.context_error = True
                    raise VsrUnavailable("La GPU non risponde. Riavvia il servizio locale.") from error
                if isinstance(error, cp.cuda.memory.OutOfMemoryError) or "out of memory" in reason:
                    raise VsrUnavailable("VRAM insufficiente. Prova una qualità o una scala inferiore.") from error
                raise
        return data


class FrameServer(ThreadingHTTPServer):
    def __init__(self, extension_id, worker, gpu, listener=None):
        super().__init__(FRAME_ADDRESS, FrameHandler, bind_and_activate=listener is None)
        if listener is not None:
            self.socket.close()
            self.socket = listener
            self.server_name, self.server_port = self.server_address = listener.getsockname()
        self.origin = f"chrome-extension://{extension_id}"
        self.worker = worker
        self.gpu = gpu
        self.engine = None
        self.frame_slots = BoundedSemaphore(4)
        self.frames = 0
        self.samples = deque(maxlen=600)
        self.activity = Lock()
        self.active_frames = 0
        self.last_frame = perf_counter()
        self.stopping = False

    def begin_frame(self):
        with self.activity:
            if self.stopping:
                return False
            self.active_frames += 1
            return True

    def end_frame(self):
        with self.activity:
            self.active_frames -= 1
            self.last_frame = perf_counter()

    def serve_until_idle(self):
        while True:
            with self.activity:
                self.timeout = IDLE_SECONDS if self.active_frames else (
                    self.last_frame + IDLE_SECONDS - perf_counter())
                if self.timeout <= 0:
                    self.stopping = True
                    return
            self.handle_request()

    def process_frame(self, *args):
        # Only the single inference worker calls this, after request validation.
        if self.engine is None:
            self.engine = NvidiaFrames(self.gpu)
            LOG.info("NVIDIA VSR · %s", self.engine.name)
        return self.engine.process(*args)


class FrameHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self.connection.settimeout(10)
        self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def log_message(self, *_):
        # Frame traffic is continuous. Startup and inference failures are logged separately.
        pass

    def reply(self, status, body, content_type="text/plain; charset=utf-8", headers=None):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, str(value))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def reject(self, status, message):
        # There may still be an unread request body on this connection.
        self.close_connection = True
        self.reply(status, message)

    def authorized(self):
        expected_host = f"127.0.0.1:{self.server.server_port}"
        if (self.headers.get_all("Host") != [expected_host] or
                self.headers.get_all("Origin") != [self.server.origin]):
            self.reject(403, "Il servizio è riservato all'estensione locale.")
            return False
        return True

    def health(self):
        start = perf_counter() - 5
        recent = [sample for sample in self.server.samples.copy() if sample[0] >= start]
        self.reply(200, json.dumps({
            "gpu": self.server.engine.name if self.server.engine else None,
            "frames": self.server.frames,
            "recent_frames": len(recent),
            "recent_fps": round(len(recent) / 5, 1),
            "recent_output_MBps": round(sum(sample[1] for sample in recent) / 5_000_000, 1),
            "recent_processing_ms": round(sum(sample[2] for sample in recent) / max(1, len(recent)), 1),
            "recent_format": recent[-1][3] if recent else None,
            "recent_input_format": recent[-1][4] if recent else None,
        }), "application/json")

    def do_POST(self):
        if not self.authorized():
            return
        if self.headers.get("Transfer-Encoding") or len(self.headers.get_all("Content-Length", [])) != 1:
            self.reject(400, "Lunghezza della richiesta non valida.")
            return
        url = urlsplit(self.path)
        if url.path == "/health" and self.headers["Content-Length"] == "0":
            self.health()
            return
        if url.path != "/frame":
            self.reject(404, "Percorso sconosciuto.")
            return
        try:
            settings = FrameSettings.from_query(url.query)
            params = parse_qs(url.query)
            output_format = params.get("format", ["rgba"])[0]
            if output_format not in ("rgba", "nv12"):
                raise ValueError("Formato di uscita non supportato.")
            input_format = params.get("input", ["rgba"])[0]
            matrix = params.get("matrix", ["bt709"])[0]
            range_value = params.get("fullRange", ["0"])[0]
            if input_format not in INPUT_FORMATS or matrix not in COLOR_MATRICES or range_value not in ("0", "1"):
                raise ValueError("Formato o spazio colore sorgente non supportato.")
            length = int(self.headers.get("Content-Length", "0"))
            if length != settings.byte_count(input_format) or self.headers.get_content_type() != "application/octet-stream":
                raise ValueError("Dimensione del fotogramma non valida.")
        except (KeyError, ValueError, OverflowError) as error:
            self.reject(400, str(error) if isinstance(error, ValueError) else "Parametri non validi.")
            return
        if not self.server.frame_slots.acquire(blocking=False):
            self.reject(429, "La GPU sta già elaborando un fotogramma.")
            return
        frame_started = False
        try:
            pixels = self.rfile.read(length)
            if len(pixels) != length:
                self.reject(400, "Fotogramma incompleto.")
                return
            frame_started = self.server.begin_frame()
            if not frame_started:
                self.reject(429, "Il servizio locale si sta fermando.")
                return
            try:
                start = perf_counter()
                data = self.server.worker.submit(self.server.process_frame, pixels, settings,
                                                 output_format, input_format, matrix, range_value == "1").result()
                finished = perf_counter()
            except VsrUnavailable as error:
                self.reply(503, str(error))
                return
            except Exception as error:
                LOG.exception("NVIDIA VSR")
                self.reply(503, f"Elaborazione NVIDIA non riuscita: {error}")
                return
            width, height = settings.output_size
            self.server.frames += 1
            self.server.samples.append((finished, len(data), 1000 * (finished - start), output_format, input_format))
            self.reply(200, data, "application/octet-stream", {
                "X-VSR-Width": width, "X-VSR-Height": height, "X-VSR-Quality": settings.quality,
                "X-VSR-Format": output_format})
        finally:
            if frame_started:
                self.server.end_frame()
            self.server.frame_slots.release()


def unpacked_extension_id(directory):
    # Chromium uses the first 128 bits of the path hash, with a-p in place of hex digits.
    prefix = sha256(os.fsencode(directory)).hexdigest()[:32]
    return prefix.translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))


def inherited_listener():
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise RuntimeError("Il servizio richiede il socket di systemd.")
    listener = socket.socket(fileno=3)
    try:
        if listener.getsockname() != FRAME_ADDRESS or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN):
            raise RuntimeError("Il socket di systemd deve ascoltare su 127.0.0.1:8730.")
        os.set_inheritable(listener.fileno(), False)
    except Exception:
        listener.close()
        raise
    return listener


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gpu", type=int, default=0)
    parser.add_argument("--socket-activation", action="store_true")
    parser.add_argument("--extension-id", default=os.environ.get(
        "RTX_VSR_EXTENSION_ID", unpacked_extension_id(Path(__file__).resolve().parents[1] / "extension")),
        help="ID Chromium se l'estensione è caricata da una cartella diversa")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-p]{32}", args.extension_id):
        parser.error("--extension-id deve essere un ID Chromium di 32 lettere da a a p")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="nvidia-vsr") as worker:
            listener = inherited_listener() if args.socket_activation else None
            with FrameServer(args.extension_id, worker, args.gpu, listener) as server:
                LOG.info("VSR Linux · http://127.0.0.1:8730 · %s", server.origin)
                if args.socket_activation:
                    server.serve_until_idle()
                else:
                    server.serve_forever()
    except KeyboardInterrupt:
        return
    except Exception as error:
        parser.exit(1, f"VSR Linux: {error}\n")


if __name__ == "__main__":
    main()
