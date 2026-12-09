const toggle = document.querySelector("#toggle");
const state = document.querySelector("#state");
const actual = document.querySelector("#actual");
const quality = document.querySelector("#quality");
const scale = document.querySelector("#scale");

let tabId;
let enabled = false;
let busy = false;
let route = null;
let embeddedOrigin;

function selection() {
  return { quality: Number(quality.value), scale: scale.value === "1440p" ? scale.value : Number(scale.value) };
}

function display(result) {
  enabled = result.enabled;
  toggle.textContent = enabled ? "Disattiva" : "Attiva";
  toggle.setAttribute("aria-pressed", String(enabled));
  if (state.textContent !== result.reason) state.textContent = result.reason;
  state.dataset.phase = result.phase;
  actual.hidden = result.phase !== "active";
  if (!actual.hidden) {
    const name = quality.querySelector('option[value="' + result.quality + '"]')?.textContent;
    actual.textContent = name + " · " + result.width + "×" + result.height +
      " → " + result.outputWidth + "×" + result.outputHeight;
  }
}

async function refresh() {
  if (busy || !route) return;
  try {
    display(await chrome.tabs.sendMessage(tabId, { type: "vsr-get" }, { documentId: route.documentId }));
  } catch {
    // The frame may have navigated while the popup was open.
  }
}

async function findPlayerInPage() {
  const [main] = await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  const info = await chrome.tabs.sendMessage(tabId, { type: "vsr-discover" }, { documentId: main.documentId });
  return { main, embedded: info.area ? undefined : info.embedded };
}

async function findEmbeddedPlayer(origin) {
  const frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
  const candidates = await Promise.allSettled(frames.filter(frame => frame.frameId !== 0).map(async frame => ({
    frame,
    info: await chrome.tabs.sendMessage(tabId, { type: "vsr-discover" }, { documentId: frame.documentId })
  })));
  return candidates
    .filter(candidate => candidate.status === "fulfilled" && candidate.value.info?.origin === origin)
    .map(candidate => candidate.value)
    .sort((left, right) => right.info.area - left.info.area)[0]?.frame;
}

async function setRoute(newRoute) {
  const result = await chrome.runtime.sendMessage({ type: "vsr-select", tabId, selection: newRoute });
  if (!result?.ok) throw new Error("Impossibile selezionare il lettore.");
  route = newRoute;
}

function showEmbeddedOrigin(origin) {
  embeddedOrigin = origin;
  if (origin) state.textContent = "Lettore incorporato su " + new URL(origin).hostname + ".";
}

async function initialize() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  const settings = await chrome.storage.local.get({ quality: 2, scale: 2 });
  quality.value = settings.quality;
  scale.value = settings.scale;
  if (!tabId || (tab.url && !/^https?:/.test(tab.url))) {
    state.textContent = "Apri una pagina con un video.";
    return;
  }
  try {
    const stored = await chrome.runtime.sendMessage({ type: "vsr-route", tabId });
    route = stored?.route ?? null;
    if (route) {
      try {
        display(await chrome.tabs.sendMessage(tabId, { type: "vsr-get" }, { documentId: route.documentId }));
      } catch {
        await setRoute(null);
      }
    }
    if (!route) showEmbeddedOrigin((await findPlayerInPage()).embedded);
    toggle.disabled = false;
  } catch {
    state.textContent = "Chromium non consente l’accesso a questa pagina.";
  }
  setInterval(refresh, 400);
}

toggle.addEventListener("click", async () => {
  busy = true;
  toggle.disabled = true;
  try {
    if (!enabled) {
      if (embeddedOrigin && !await chrome.permissions.request({ origins: [embeddedOrigin + "/*"] })) {
        state.textContent = "Accesso al lettore incorporato non concesso.";
        return;
      }
      const { main, embedded } = await findPlayerInPage();
      if (embedded && embedded !== embeddedOrigin) {
        showEmbeddedOrigin(embedded);
        state.textContent += " Premi di nuovo Attiva per concedere l’accesso.";
        return;
      }
      const frame = embedded ? await findEmbeddedPlayer(embedded) : main;
      if (!frame) {
        state.textContent = "Il lettore incorporato non è accessibile.";
        return;
      }
      await setRoute({ frameId: frame.frameId, documentId: frame.documentId });
    }
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "vsr-toggle", enabled: !enabled, ...selection()
    }, { documentId: route.documentId });
    display(result);
    if (!result.enabled) {
      await setRoute(null);
      showEmbeddedOrigin((await findPlayerInPage()).embedded);
    }
  } catch {
    state.textContent = "Chromium non consente l’accesso a questa pagina.";
  } finally {
    busy = false;
    toggle.disabled = false;
  }
});

document.querySelector("#settings").addEventListener("change", () => {
  void chrome.storage.local.set(selection());
});

void initialize();
