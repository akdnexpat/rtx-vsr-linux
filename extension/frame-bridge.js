async function connect(event) {
  if (event.source !== parent || parent === window || event.data?.type !== "vsr-bridge" ||
      typeof event.data.key !== "string" || event.data.key.length !== 36 ||
      event.ports.length !== 1) return;
  const [port] = event.ports;
  try {
    if (!await chrome.runtime.sendMessage({ type: "vsr-accept-bridge", key: event.data.key })) {
      port.close();
      return;
    }
  } catch {
    port.close();
    return;
  }
  window.removeEventListener("message", connect);
  port.onmessage = async ({ data }) => {
    try {
      const result = await processFrame(data.frame);
      const transfer = result.pixels ? [result.pixels] : [];
      port.postMessage({ id: data.id, result }, transfer);
    } catch (error) {
      port.postMessage({ id: data.id, result: { ok: false, reason: error.message, transient: error.transient } });
    }
  };
  port.postMessage({ ready: true });
}

window.addEventListener("message", connect);
