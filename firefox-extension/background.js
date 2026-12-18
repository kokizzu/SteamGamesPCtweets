"use strict";

let bundledPosts;
async function recoverPosts(ids) {
  bundledPosts ??= fetch(browser.runtime.getURL("recovered-posts.json"))
    .then(response => response.json()).catch(() => ({}));
  const local = await bundledPosts;
  const found = [];
  for (const id of ids) {
    if (local[id]) {
      found.push({ ...local[id], fromEmbed: true });
      continue;
    }
    try {
      const response = await fetch(postRecovery.url(id), {
        credentials: "omit", redirect: "error", signal: AbortSignal.timeout(6000)
      });
      if (response.status === 429) break;
      if (!response.ok) continue;
      const post = postRecovery.parse(id, await response.json());
      if (post) found.push(post);
    } catch {
      // A missing embed leaves the original DOM record available for the next run.
    }
  }
  return found;
}

// Keep one writer for candidate and claim history while the X tab continues scrolling.
let tail = Promise.resolve();
let batches = 0;
let resuming = false;
browser.action?.onClicked.addListener(() => browser.runtime.openOptionsPage());
const scans = new Map();
function stream(message, sender) {
  const key = `${sender.tab.id}/${message.scanId}`;
  if (message.type === "X_COLLECTION_DONE") {
    scans.delete(sender.tab.id);
    return tail;
  }
  let scan = scans.get(sender.tab.id);
  if (scan?.key !== key) {
    scan = { key, runId: message.scanId, seen: new Set(), library: null };
    scans.set(sender.tab.id, scan);
  }
  const ids = [...new Set(message.appIds)].filter(id => !scan.seen.has(id));
  if (!ids.length) return tail;
  for (const id of ids) scan.seen.add(id);
  batches++;
  tail = tail.then(async () => {
    if (scan.failure) return scan.failure;
    const result = await SteamGamesSteam.runAutoWorkflow("", ids, scan);
    if (!result.ok) scan.failure = result;
    return result;
  }).catch(error => (scan.failure = { ok: false, message: error.message }))
    .finally(() => { batches--; });
  return tail;
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === "STEAM_RESUME" || message?.type === "STEAM_STATUS") {
    if (sender.tab && sender.url !== browser.runtime.getURL("popup.html")) return undefined;
    const busy = Boolean(batches || resuming || SteamGamesSteam.isRunning());
    if (message.type === "STEAM_STATUS") return Promise.resolve({ busy });
    if (busy) return Promise.resolve({ ok: false, busy, message: "Steam queue already active." });
    resuming = true;
    return resumeSavedGames().finally(() => { resuming = false; });
  }
  if (message?.type === "X_LINKS" || (message?.type === "X_COLLECTION_DONE" && message.scanId)) {
    if (!sender.tab || !/^https:\/\/x\.com\/SteamGamesPC\/?(?:[?#]|$)/i.test(sender.url) ||
        (message.type === "X_LINKS" && (!Array.isArray(message.appIds) ||
          !message.appIds.every(id => /^\d{4,12}$/.test(id))))) return undefined;
    return stream(message, sender);
  }
  if (message?.type === "X_RECOVER" && /^https:\/\/x\.com\/SteamGamesPC\/?(?:[?#]|$)/i.test(sender.url) &&
      Array.isArray(message.ids) && message.ids.length <= 30 && message.ids.every(id => /^\d{8,24}$/.test(id))) {
    return recoverPosts(message.ids);
  }
  if (message?.type !== "X_COLLECTION_DONE" && message?.type !== "STEAM_PROCESS_SELECTED") return undefined;
  const targetId = String(message.targetId || "");
  if (targetId && !/^\d{8,24}$/.test(targetId)) return Promise.resolve({ ok: false, message: "Invalid X history boundary." });
  const appIds = message.type === "STEAM_PROCESS_SELECTED" ? message.appIds : null;
  if (appIds !== null && (!Array.isArray(appIds) || appIds.some((id) => !/^\d{4,12}$/.test(String(id))))) {
    return Promise.resolve({ ok: false, message: "Invalid Steam app selection." });
  }
  return globalThis.SteamGamesSteam.runAutoWorkflow(targetId, appIds);
});

async function resumeSavedGames() {
  const { posts = [], steamRetryAt = 0 } = await browser.storage.local.get(["posts", "steamRetryAt"]);
  if (steamRetryAt > Date.now()) {
    return { ok: false, message: `Steam cooldown until ${new Date(steamRetryAt).toLocaleString()}.` };
  }
  const ids = new Set();
  for (const post of posts) {
    if (post.handle !== "@SteamGamesPC" || post.url !== `https://x.com/SteamGamesPC/status/${post.id}`) continue;
    for (const link of post.steamLinks || []) {
      const id = link.match(/^https:\/\/store\.steampowered\.com\/app\/(\d{4,12})(?:\/|$)/)?.[1];
      if (id) ids.add(id);
    }
  }
  if (!ids.size) return { ok: false, message: "No saved Steam links. Start a scan first." };
  const scanId = String(Date.now());
  await browser.storage.local.set({ steamRunId: scanId, steamPaused: false });
  return stream({ type: "X_LINKS", scanId, appIds: [...ids] }, { tab: { id: -1 } });
}
