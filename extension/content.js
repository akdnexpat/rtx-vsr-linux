(() => {
  if (globalThis.vsrLinuxInjected) return;
  globalThis.vsrLinuxInjected = true;

  let enabled = false;
  let connected = true;
  let quality = 2;
  let scale = 2;
  let status = { phase: "off", reason: "Disattivato in questa scheda." };
  let target;
  let discovery;
  let retryAfter = 0;
  let pending = 0;
  let generation = 0;
  let expiry;
  let lastMediaTime;
  let lastShownTime = -Infinity;
  let connectionFailures = 0;
  const frameStats = [];
  const frameCounts = { callbacks: 0, busy: 0, waiting: 0, paced: 0, submitted: 0, stale: 0, errors: 0 };
  let latestFailure;

  function connectBridge(signal) {
    const iframe = document.createElement("iframe");
    const url = chrome.runtime.getURL("frame-bridge.html");
    const origin = "chrome-extension://" + chrome.runtime.id;
    iframe.hidden = true;
    iframe.setAttribute("aria-hidden", "true");
    iframe.src = url;
    const { port1, port2 } = new MessageChannel();
    const requests = new Map();
    let active = false;
    let closed = false;
    let loaded = false;
    let nextId = 0;
    const deadline = setTimeout(close, 2500);

    function close() {
      if (closed) return;
      closed = true;
      active = false;
      clearTimeout(deadline);
      signal.removeEventListener("abort", close);
      port1.close();
      port2.close();
      iframe.remove();
      for (const { finish } of requests.values()) finish({ dropped: true });
    }

    port1.onmessage = ({ data }) => {
      if (data.ready === true) {
        clearTimeout(deadline);
        active = true;
        return;
      }
      requests.get(data.id)?.finish(data.result);
    };
    iframe.addEventListener("load", async () => {
      if (loaded) return close();
      loaded = true;
      try {
        const ticket = await chrome.runtime.sendMessage({ type: "vsr-create-bridge" });
        if (closed || !ticket?.key) return close();
        iframe.contentWindow.postMessage({ type: "vsr-bridge", key: ticket.key }, origin, [port2]);
      } catch {
        close();
      }
    });
    signal.addEventListener("abort", close, { once: true });
    document.documentElement.append(iframe);

    return {
      get active() {
        return active && iframe.isConnected;
      },
      send(frame) {
        if (!iframe.isConnected) close();
        if (!active) return undefined;
        return new Promise(resolve => {
          const id = ++nextId;
          const timeout = setTimeout(close, 16000);
          requests.set(id, {
            finish(result) {
              requests.delete(id);
              clearTimeout(timeout);
              resolve(result);
            }
          });
          try {
            port1.postMessage({ id, frame }, [frame.pixels]);
          } catch {
            close();
          }
        });
      }
    };
  }

  function stopIfInvalidated(error) {
    if (connected && (!globalThis.chrome?.runtime?.id ||
        error?.message?.includes("Extension context invalidated"))) {
      connected = false;
      enabled = false;
      clearInterval(discovery);
      if (target) detach();
    }
    return !connected;
  }

  function publish(phase, reason, details = {}) {
    status = { phase, reason, ...details };
    if (stopIfInvalidated()) return;
    try {
      void chrome.runtime.sendMessage({ type: "vsr-status", phase }).catch(stopIfInvalidated);
    } catch (error) {
      stopIfInvalidated(error);
    }
  }

  function hide() {
    clearTimeout(expiry);
    if (target) {
      target.canvas.style.display = "none";
      target.badge.style.display = "none";
    }
  }

  function invalidate(reason) {
    generation++;
    retryAfter = 0;
    connectionFailures = 0;
    lastMediaTime = undefined;
    lastShownTime = -Infinity;
    hide();
    publish(enabled ? "waiting" : "off", reason);
  }

  function videosIn(root, embeds) {
    const videos = Array.from(root.querySelectorAll("video"));
    for (const frame of root.querySelectorAll("iframe")) {
      if (frame.contentDocument) videos.push(...videosIn(frame.contentDocument, embeds));
      else if (embeds && frame.src) {
        const url = new URL(frame.src);
        const area = visibleArea(frame);
        if (area >= 160 * 90 && /^https?:$/.test(url.protocol)) embeds.push({ origin: url.origin, area });
      }
    }
    if (!videos.length) {
      for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) videos.push(...videosIn(element.shadowRoot, embeds));
      }
    }
    return videos;
  }

  function visibleArea(element) {
    let bounds = element.getBoundingClientRect();
    let visible = bounds.width * bounds.height;
    let view = element.ownerDocument.defaultView;
    while (view && visible > 0) {
      visible = Math.min(visible,
        Math.max(0, Math.min(view.innerWidth, bounds.right) - Math.max(0, bounds.left)) *
        Math.max(0, Math.min(view.innerHeight, bounds.bottom) - Math.max(0, bounds.top)));
      if (view === window) break;
      const frame = view.frameElement;
      view = frame?.ownerDocument.defaultView;
      if (frame) bounds = frame.getBoundingClientRect();
    }
    return visible;
  }

  function discover() {
    const embeds = [];
    const videos = videosIn(document, embeds);
    const area = videos.reduce((largest, video) => Math.max(largest, visibleArea(video)), 0);
    embeds.sort((left, right) => right.area - left.area);
    return { origin: location.origin, area, embedded: embeds[0]?.origin };
  }

  function locate() {
    if (stopIfInvalidated()) return;
    let candidate;
    let largest = 0;
    for (const video of videosIn(document)) {
      if (video.readyState < 2) continue;
      const score = visibleArea(video) * (video.paused ? 1 : 2);
      if (score > largest) {
        largest = score;
        candidate = video;
      }
    }
    if (candidate && target?.video === candidate) {
      position(target);
      return;
    }
    if (target) detach();
    if (candidate) attach(candidate);
    else if (status.reason !== "In attesa di un video visibile.") {
      publish("waiting", "In attesa di un video visibile.");
    }
  }

  function attach(video) {
    const doc = video.ownerDocument;
    let canvas = doc.createElement("canvas");
    let renderer;
    try {
      renderer = createYuvRenderer(canvas);
    } catch {
      canvas = doc.createElement("canvas");
    }
    canvas.className = "vsr-linux-output";
    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, {
      position: "fixed", pointerEvents: "none", display: "none", margin: "0"
    });
    const badge = doc.createElement("span");
    badge.className = "vsr-linux-badge";
    badge.setAttribute("aria-label", "NVIDIA Video Super Resolution attivo");
    Object.assign(badge.style, {
      position: "fixed", zIndex: "2", display: "none", pointerEvents: "none",
      transform: "translateX(-100%)", alignItems: "center", gap: "6px",
      color: "#e7fff5", background: "#0d2525ed", border: "1px solid #68dabe9e",
      borderRadius: "6px", padding: "5px 8px", font: "700 13px/1.2 system-ui,sans-serif"
    });
    const icon = doc.createElement("img");
    icon.src = chrome.runtime.getURL("icons/vsr-32.png");
    icon.alt = "";
    icon.width = 20;
    icon.height = 20;
    icon.addEventListener("error", () => icon.remove(), { once: true });
    badge.append(icon, doc.createTextNode("VSR"));
    const output = renderer ? undefined : canvas.getContext("2d", { alpha: false });
    const events = new AbortController();
    const options = { signal: events.signal };
    const resize = new ResizeObserver(() => position(current));
    const current = { video, canvas, badge, output, renderer, events, resize, callback: undefined,
      bridge: connectBridge(events.signal),
      format: renderer || typeof VideoFrame === "function" ? "nv12" : "rgba" };
    target = current;
    // Keep the frame at the video's stacking level, beneath the player's controls.
    video.after(canvas, badge);
    position(current);
    resize.observe(video);
    const refresh = () => invalidate("In attesa del prossimo fotogramma.");
    if (renderer) {
      canvas.addEventListener("webglcontextlost", () => {
        const replacement = canvas.cloneNode();
        canvas.replaceWith(replacement);
        current.canvas = replacement;
        current.renderer = undefined;
        current.output = replacement.getContext("2d", { alpha: false });
        current.format = typeof VideoFrame === "function" ? "nv12" : "rgba";
        refresh();
      }, options);
    }
    for (const event of ["seeking", "emptied", "loadstart", "resize", "encrypted"]) {
      video.addEventListener(event, refresh, options);
    }
    video.addEventListener("pause", () => {
      invalidate("Video in pausa.");
    }, options);
    video.addEventListener("ended", () => invalidate("Video terminato."), options);
    doc.addEventListener("fullscreenchange", () => { position(current); refresh(); }, options);
    doc.addEventListener("scroll", () => position(current), { ...options, capture: true });
    doc.defaultView.addEventListener("resize", () => position(current), options);
    for (const event of ["pointerenter", "pointerleave", "focusin", "focusout"]) {
      video.addEventListener(event, () => position(current), options);
    }
    invalidate("Avvio del modello NVIDIA…");
    schedule(current);
  }

  function detach() {
    const current = target;
    target = undefined;
    current.events.abort();
    current.resize.disconnect();
    current.video.cancelVideoFrameCallback(current.callback);
    current.renderer?.close();
    current.canvas.width = current.canvas.height = 0;
    if (current.capture) current.capture.canvas.width = current.capture.canvas.height = 0;
    current.canvas.remove();
    current.badge.remove();
    invalidate("In attesa di un video visibile.");
  }

  function position({ video, canvas, badge }) {
    const rect = video.getBoundingClientRect();
    const style = video.ownerDocument.defaultView.getComputedStyle(video);
    Object.assign(canvas.style, {
      left: rect.left + "px", top: rect.top + "px",
      width: rect.width + "px", height: rect.height + "px",
      zIndex: style.zIndex,
      objectFit: style.objectFit, objectPosition: style.objectPosition,
      clipPath: video.controls && video.matches(":hover, :focus-within") ? "inset(0 0 48px 0)" : "none"
    });
    badge.style.left = rect.right - 16 + "px";
    badge.style.top = rect.top + 16 + "px";
  }

  function createYuvRenderer(canvas) {
    const gl = canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, stencil: false,
      failIfMajorPerformanceCaveat: true
    });
    if (!gl) return undefined;
    const source = [
      `#version 300 es
      out vec2 uv;
      void main() {
        vec2 p = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
        uv = vec2(p.x, 1.0 - p.y);
        gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
      }`,
      `#version 300 es
      precision mediump float;
      in vec2 uv;
      uniform sampler2D luma;
      uniform sampler2D chroma;
      out vec4 color;
      void main() {
        float y = texture(luma, uv).r;
        vec2 c = texture(chroma, uv).rg - vec2(128.0 / 255.0);
        color = vec4(y + 1.5748 * c.y, y - 0.187324 * c.x - 0.468124 * c.y, y + 1.8556 * c.x, 1.0);
      }`
    ];
    const program = gl.createProgram();
    const shaders = [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER].map((type, index) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source[index]);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      return shader;
    });
    gl.linkProgram(program);
    for (const shader of shaders) gl.deleteShader(shader);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error("Impossibile inizializzare il disegno NV12.");
    }
    gl.useProgram(program);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const textures = ["luma", "chroma"].map((name, index) => {
      const texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(gl.getUniformLocation(program, name), index);
      return texture;
    });
    let oldWidth = 0;
    let oldHeight = 0;
    function draw(buffer, width, height) {
      if (gl.isContextLost()) return false;
      const resize = oldWidth !== width || oldHeight !== height;
      const chromaWidth = Math.ceil(width / 2);
      const chromaHeight = Math.ceil(height / 2);
      const area = width * height;
      for (let index = 0; index < textures.length; index++) {
        const [w, h, internal, format, offset, length] = index === 0 ?
          [width, height, gl.R8, gl.RED, 0, area] :
          [chromaWidth, chromaHeight, gl.RG8, gl.RG, area, chromaWidth * chromaHeight * 2];
        gl.activeTexture(gl.TEXTURE0 + index);
        gl.bindTexture(gl.TEXTURE_2D, textures[index]);
        if (resize) gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, gl.UNSIGNED_BYTE, null);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, format, gl.UNSIGNED_BYTE,
                         new Uint8Array(buffer, offset, length));
      }
      oldWidth = width;
      oldHeight = height;
      if (resize) gl.viewport(0, 0, width, height);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    }

    return {
      draw,
      close() {
        if (gl.isContextLost()) return;
        for (const texture of textures) gl.deleteTexture(texture);
        gl.deleteProgram(program);
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      }
    };
  }

  function drawFrame(current, result, data, mediaTime) {
    const { canvas, output } = current;
    const { width, height, format } = result;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    if (current.renderer) return format === "nv12" && current.renderer.draw(data, width, height);
    if (format === "rgba") {
      output.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0);
      return true;
    }
    try {
      const frame = new VideoFrame(data, {
        format: "NV12", codedWidth: width, codedHeight: height, timestamp: Math.round(mediaTime * 1e6),
        colorSpace: { primaries: "bt709", transfer: "iec61966-2-1", matrix: "bt709", fullRange: true },
        transfer: [data]
      });
      try {
        output.drawImage(frame, 0, 0);
      } finally {
        frame.close();
      }
      return true;
    } catch {
      current.format = "rgba";
      return false;
    }
  }

  function unsupported(video) {
    if (video.mediaKeys) return "Video protetto. Riproduzione originale.";
    const fullscreen = video.ownerDocument.fullscreenElement;
    if (fullscreen === video || (fullscreen && !fullscreen.contains(target.canvas))) {
      return "Questo player non consente la sovrapposizione a schermo intero.";
    }
    if (video.videoWidth > 1920 || video.videoHeight > 1080) {
      return "Scegli una risoluzione di 1080p o inferiore nel player.";
    }
    if (video.videoHeight > 720 && scale !== "1440p") {
      return "Seleziona 2K (1440p) per elaborare una sorgente a 1080p.";
    }
    return "";
  }

  function schedule(current) {
    current.callback = current.video.requestVideoFrameCallback((now, metadata) => {
      if (stopIfInvalidated()) return;
      schedule(current);
      frameCounts.callbacks++;
      const maxPending = status.phase === "active" ? (current.bridge.active ? 4 : 3) : 1;
      if (pending >= maxPending) {
        frameCounts.busy++;
        return;
      }
      if (now < retryAfter || document.hidden || current.video.paused || current.video.seeking) {
        frameCounts.waiting++;
        return;
      }
      if (lastMediaTime !== undefined && metadata.mediaTime - lastMediaTime < 1 / 60 - 0.001) {
        frameCounts.paced++;
        return;
      }
      lastMediaTime = metadata.mediaTime;
      const reason = unsupported(current.video);
      if (reason) {
        hide();
        if (status.reason !== reason) publish("original", reason);
        return;
      }
      void enhance(current, metadata.mediaTime);
    });
  }

  async function capturePixels(current, width, height, mediaTime) {
    const { video } = current;
    if (typeof VideoFrame === "function" && width % 2 === 0 && height % 2 === 0) {
      try {
        const frame = new VideoFrame(video, { timestamp: Math.round(mediaTime * 1e6) });
        try {
          const color = frame.colorSpace;
          const matrix = { bt709: "bt709", bt470bg: "bt601", smpte170m: "bt601" }[color.matrix];
          const rect = frame.visibleRect;
          if (["I420", "NV12"].includes(frame.format) && matrix && typeof color.fullRange === "boolean" &&
              ["bt709", "bt470bg", "smpte170m"].includes(color.primaries) &&
              ["bt709", "smpte170m", "iec61966-2-1"].includes(color.transfer) &&
              rect.width === width && rect.height === height && !frame.rotation && !frame.flip) {
            const area = width * height;
            const layout = [{ offset: 0, stride: width }];
            if (frame.format === "I420") {
              layout.push({ offset: area, stride: width / 2 }, { offset: area * 1.25, stride: width / 2 });
            } else {
              layout.push({ offset: area, stride: width });
            }
            const bytes = new Uint8Array(area * 1.5);
            await frame.copyTo(bytes, { layout });
            return { pixels: bytes.buffer, inputFormat: frame.format.toLowerCase(), matrix,
              fullRange: color.fullRange };
          }
        } finally {
          frame.close();
        }
      } catch {
        // Canvas still handles frames Chromium can't expose as CPU-readable YUV.
      }
    }

    if (current.events.signal.aborted) return;
    const input = current.capture ??= new OffscreenCanvas(width, height)
      .getContext("2d", { willReadFrequently: true, alpha: false });
    if (input.canvas.width !== width || input.canvas.height !== height) {
      input.canvas.width = width;
      input.canvas.height = height;
    }
    input.drawImage(video, 0, 0, width, height);
    return {
      pixels: input.getImageData(0, 0, width, height).data.buffer,
      inputFormat: "rgba", matrix: "bt709", fullRange: true
    };
  }

  async function enhance(current, mediaTime) {
    const { video, canvas, badge } = current;
    const width = video.videoWidth;
    const height = video.videoHeight;
    const request = generation;
    const start = performance.now();
    pending++;
    frameCounts.submitted++;

    try {
      if (current.sourceWidth !== width || current.sourceHeight !== height) {
        current.sourceWidth = width;
        current.sourceHeight = height;
        if (status.phase === "active") {
          hide();
          publish("waiting", "Cambio di risoluzione…");
        }
      }
      const captured = await capturePixels(current, width, height, mediaTime);
      if (request !== generation || current !== target) return;
      const captureDone = performance.now();
      const frame = { width, height, quality, scale, ...captured, format: current.format };
      const output = current.bridge.send(frame);
      const result = await (output ?? chrome.runtime.sendMessage({
        ...frame, type: "vsr-frame", pixels: new Blob([frame.pixels], { type: "application/octet-stream" })
      }));
      if (request !== generation || current !== target) return;
      if (result?.dropped) return;
      if (!result?.ok) {
        const error = new Error(result?.reason ?? "Connessione con l’estensione interrotta.");
        error.transient = result?.transient;
        throw error;
      }
      const responseDone = performance.now();
      const outputPixels = result.pixels instanceof ArrayBuffer ? result.pixels : await result.pixels.arrayBuffer();
      const outputReady = performance.now();
      if (request !== generation || current !== target) return;
      if (video.videoWidth !== width || video.videoHeight !== height || video.paused || video.seeking || document.hidden) return;
      if (mediaTime <= lastShownTime || video.currentTime - mediaTime > 0.13) {
        frameCounts.stale++;
        return;
      }

      if (!drawFrame(current, result, outputPixels, mediaTime)) return;
      if (canvas.style.display === "none") {
        position(current);
        canvas.style.display = "block";
        badge.style.display = "inline-flex";
      }
      lastShownTime = mediaTime;
      connectionFailures = 0;
      if (status.phase !== "active") {
        publish("active", "VSR NVIDIA attivo.", {
          width, height, outputWidth: result.width, outputHeight: result.height, quality: result.quality
        });
      }
      const displayed = performance.now();
      frameStats.push({ time: displayed, ms: displayed - start, captureMs: captureDone - start,
        responseMs: responseDone - captureDone, readMs: outputReady - responseDone,
        drawMs: displayed - outputReady, direct: Boolean(output), gl: Boolean(current.renderer) });
      if (frameStats.length > 3600) frameStats.shift();
      clearTimeout(expiry);
      expiry = setTimeout(() => {
        hide();
        publish("waiting", "In attesa del prossimo fotogramma.");
      }, 180);
    } catch (error) {
      if (stopIfInvalidated(error)) return;
      if (request !== generation || current !== target || mediaTime <= lastShownTime) return;
      frameCounts.errors++;
      hide();
      if (error.name === "SecurityError" && current.capture) current.capture.canvas.width = 1;
      let delay = 1000;
      if (error.name === "SecurityError") delay = 3000;
      else if (error.transient) {
        delay = 150 * 2 ** Math.min(connectionFailures, 4);
        connectionFailures++;
      }
      retryAfter = performance.now() + delay;
      const reason = error.name === "SecurityError" ? "Il sito limita l’accesso ai fotogrammi." : error.message;
      latestFailure = reason;
      if (status.reason !== reason) publish("original", reason);
    } finally {
      pending--;
    }
  }

  function configure(message) {
    quality = message.quality;
    scale = message.scale;
    if (enabled) invalidate("Applicazione delle impostazioni…");
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message.type === "vsr-discover") respond(discover());
    if (message.type === "vsr-get") {
      respond({ enabled, ...status, ...(message.stats ? { stats: frameStats, counts: frameCounts, latestFailure } : {}) });
    }
    if (message.type === "vsr-settings") {
      configure(message);
      respond({ enabled, ...status });
    }
    if (message.type === "vsr-toggle") {
      enabled = message.enabled;
      clearInterval(discovery);
      if (enabled) {
        frameStats.length = 0;
        configure(message);
        locate();
        discovery = setInterval(locate, 500);
      } else {
        if (target) detach();
        frameStats.length = 0;
        publish("off", "Disattivato in questa scheda.");
      }
      respond({ enabled, ...status });
    }
  });
})();
