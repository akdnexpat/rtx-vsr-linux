importScripts("frame-transport.js");

const bridgePage = chrome.runtime.getURL("frame-bridge.html");
const defaults = { quality: 2, scale: 2 };
let settings = chrome.storage.local.get(defaults);
const routes = new Map();
const bridgeTickets = new Map();
const frameKey = tabId => "vsr-frame:" + tabId;

function routeFor(tabId) {
  if (!routes.has(tabId)) {
    const key = frameKey(tabId);
    routes.set(tabId, chrome.storage.session.get(key).then(values => values[key] ?? null));
  }
  return routes.get(tabId);
}

function setRoute(tabId, route) {
  bridgeTickets.delete(tabId);
  const key = frameKey(tabId);
  routes.set(tabId, Promise.resolve(route));
  return route ? chrome.storage.session.set({ [key]: route }) : chrome.storage.session.remove(key);
}

async function selectedSender(sender) {
  const route = await routeFor(sender.tab.id);
  return route?.documentId === sender.documentId && route?.frameId === sender.frameId;
}

chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
void chrome.storage.local.remove("token"); // Remove the credential saved by older releases.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !("quality" in changes || "scale" in changes)) return;
  settings = chrome.storage.local.get(defaults);
  void publishSettings();
});

async function publishSettings() {
  const { quality, scale } = await settings;
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(tabs.map(async ({ id }) => {
    const route = await routeFor(id);
    if (route) await chrome.tabs.sendMessage(id, { type: "vsr-settings", quality, scale }, {
      documentId: route.documentId
    });
  }));
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading") {
    void setRoute(tabId, null);
    void chrome.action.setBadgeText({ tabId, text: "" });
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  routes.delete(tabId);
  bridgeTickets.delete(tabId);
  void chrome.storage.session.remove(frameKey(tabId));
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === "vsr-create-bridge" && sender.tab && sender.url !== bridgePage) {
    selectedSender(sender).then(selected => {
      if (!selected) return respond(null);
      const key = crypto.randomUUID();
      bridgeTickets.set(sender.tab.id, { key, sender, expiry: Date.now() + 3000 });
      respond({ key });
    }, () => respond(null));
    return true;
  }
  if (message.type === "vsr-accept-bridge" && sender.tab && sender.url === bridgePage) {
    const ticket = bridgeTickets.get(sender.tab.id);
    if (!ticket || ticket.key !== message.key || ticket.expiry < Date.now()) {
      respond(false);
      return;
    }
    bridgeTickets.delete(sender.tab.id);
    selectedSender(ticket.sender).then(respond, () => respond(false));
    return true;
  }

  if (sender.url === chrome.runtime.getURL("popup.html") && Number.isInteger(message.tabId)) {
    if (message.type === "vsr-route") {
      routeFor(message.tabId).then(route => respond({ route }));
      return true;
    }
    if (message.type === "vsr-select") {
      const { selection } = message;
      if (selection !== null && (!Number.isInteger(selection?.frameId) || typeof selection.documentId !== "string")) {
        respond({ ok: false });
        return;
      }
      setRoute(message.tabId, selection).then(() => respond({ ok: true }), () => respond({ ok: false }));
      return true;
    }
  }
  if (message.type === "vsr-status" && sender.tab) {
    const tabId = sender.tab.id;
    void selectedSender(sender).then(selected => {
      if (!selected) return;
      void chrome.action.setBadgeBackgroundColor({ tabId, color: "#11765f" });
      void chrome.action.setBadgeText({ tabId, text: message.phase === "active" ? "ON" : "" });
    });
    return;
  }
  if (message.type === "vsr-frame" && sender.tab) {
    selectedSender(sender).then(selected => {
      if (!selected) throw new Error("Il lettore non è più attivo in questa scheda.");
      return processFrame(message, true);
    }).then(respond, error => {
      respond({ ok: false, reason: error.message, transient: error.transient });
    });
    return true;
  }
});
