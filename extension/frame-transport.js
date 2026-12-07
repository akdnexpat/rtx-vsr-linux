const service = "http://127.0.0.1:8730";

async function request(path, body, timeout) {
  let response;
  try {
    response = await fetch(service + path, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/octet-stream" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeout)
    });
  } catch {
    const error = new Error("Servizio locale non raggiungibile o ancora in avvio.");
    error.transient = true;
    throw error;
  }
  if (!response.ok && response.status !== 429) throw new Error(await response.text());
  return response;
}

async function processFrame(message, useBlob = false) {
  const { width, height, quality, scale, pixels, format,
    inputFormat, matrix, fullRange } = message;
  const maxHeight = scale === "1440p" ? 1080 : 720;
  const yuv = inputFormat !== "rgba";
  const sizeIn = useBlob && pixels instanceof Blob ? pixels.size :
    !useBlob && pixels instanceof ArrayBuffer ? pixels.byteLength : 0;
  if (!sizeIn ||
      !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 16 || width > 1920 || height < 16 || height > maxHeight ||
      (yuv && (width % 2 !== 0 || height % 2 !== 0)) ||
      sizeIn !== width * height * (yuv ? 1.5 : 4) ||
      ![1, 2, 3, 4].includes(quality) || ![1.5, 2, "1440p"].includes(scale) ||
      !["rgba", "i420", "nv12"].includes(inputFormat) ||
      !["bt709", "bt601"].includes(matrix) || typeof fullRange !== "boolean" ||
      !["rgba", "nv12"].includes(format)) {
    throw new Error("Formato del fotogramma non valido.");
  }
  const query = new URLSearchParams({
    width, height, quality, scale, format,
    input: inputFormat, matrix, fullRange: Number(fullRange)
  });
  const response = await request("/frame?" + query, pixels, 15000);
  if (response.status === 429) {
    await response.body?.cancel();
    return { dropped: true };
  }
  const outputWidth = Number(response.headers.get("X-VSR-Width"));
  const outputHeight = Number(response.headers.get("X-VSR-Height"));
  const outputQuality = Number(response.headers.get("X-VSR-Quality"));
  const outputFormat = response.headers.get("X-VSR-Format") ?? "rgba";
  const output = await response.arrayBuffer();
  const area = outputWidth * outputHeight;
  const size = outputFormat === "nv12" ?
    area + 2 * Math.ceil(outputWidth / 2) * Math.ceil(outputHeight / 2) : 4 * area;
  const factor = scale === "1440p" ? Math.min(4, 2560 / width, 1440 / height) : scale;
  if (outputWidth !== Math.round(width * factor) || outputHeight !== Math.round(height * factor) ||
      outputQuality !== quality || !["rgba", "nv12"].includes(outputFormat) || output.byteLength !== size) {
    throw new Error("Risposta del servizio non valida.");
  }
  return { ok: true, pixels: useBlob ? new Blob([output]) : output, width: outputWidth, height: outputHeight,
    quality: outputQuality, format: outputFormat };
}
