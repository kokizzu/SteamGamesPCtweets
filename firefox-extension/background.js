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

browser.runtime.onMessage.addListener((message, sender) => {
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
