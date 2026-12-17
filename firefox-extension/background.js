"use strict";

browser.runtime.onMessage.addListener((message) => {
  if (message?.type !== "X_COLLECTION_DONE" && message?.type !== "STEAM_PROCESS_SELECTED") return undefined;
  const targetId = String(message.targetId || "");
  if (targetId && !/^\d{8,24}$/.test(targetId)) return Promise.resolve({ ok: false, message: "Invalid X history boundary." });
  const appIds = message.type === "STEAM_PROCESS_SELECTED" ? message.appIds : null;
  if (appIds !== null && (!Array.isArray(appIds) || appIds.some((id) => !/^\d{4,12}$/.test(String(id))))) {
    return Promise.resolve({ ok: false, message: "Invalid Steam app selection." });
  }
  return globalThis.SteamGamesSteam.runAutoWorkflow(targetId, appIds);
});
