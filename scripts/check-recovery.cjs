"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const read = name => fs.readFileSync("firefox-extension/" + name, "utf8");
const id = "2131354810356297736";
const item = {
  id_str: id, user: { screen_name: "SteamGamesPC" }, text: "Free Weekend",
  entities: { urls: [{ expanded_url: "https://store.steampowered.com/app/1150530/game/" }] }
};
async function main() {
  let listener;
  const runtime = { getURL: name => name, onMessage: { addListener(fn) { listener = fn; } } };
  const context = vm.createContext({ browser: { runtime }, AbortSignal, fetch: async (url, options) => {
    if (url === "recovered-posts.json") return { json: async () => ({}) };
    assert.equal(options.credentials, "omit");
    assert.equal(url, context.postRecovery.url(id));
    return { ok: true, json: async () => item };
  } });
  vm.runInContext(read("recovery.js"), context);
  vm.runInContext(read("background.js"), context);
  const sender = { url: "https://x.com/SteamGamesPC" };
  const message = { type: "X_RECOVER", ids: [id] };
  const [post] = await listener(message, sender);
  assert.equal(post.steamLinks[0], "https://store.steampowered.com/app/1150530/");
  assert.equal(context.postRecovery.parse("123456789", item), null);
  assert.equal(context.postRecovery.parse(id, { ...item, retweeted_status: {} }), null);
  item.user.screen_name += "_other";
  assert.equal((await listener(message, sender)).length, 0);

  const local = process.env.EXPORT_FILE ? JSON.parse(read("recovered-posts.json")) : { [id]: post };
  const state = process.env.EXPORT_FILE ? JSON.parse(fs.readFileSync(process.env.EXPORT_FILE, "utf8"))
    : { posts: [{ id, text: "", steamLinks: [] }] };
  const ids = state.posts.map(p => p.id);
  let started = false;
  const popup = read("popup.js").split('$("open-x").addEventListener')[0];
  const browser = {
    runtime: { ...runtime, getManifest: () => JSON.parse(read("manifest.json")) },
    permissions: { request: async () => true },
    storage: { local: { get: async () => state, set: async values => Object.assign(state, values) } },
    tabs: { query: async () => [{ id: 8, url: "moz-extension://test/popup.html" }, { id: 7, ...sender }], sendMessage: async (id, m) => { started = id === 7 && m.type === "X_START"; } },
    scripting: { executeScript: async () => {} }
  };
  const [report, runRows] = await vm.runInNewContext(read("steam-core.js") + "\n" + popup + "\nstartXCollection().then(() => [linkedReport, runRows])", {
    browser, URL, document: { getElementById: () => ({}) }, fetch: async () => ({ json: async () => local })
  });
  assert(started);
  const blocked = runRows({ collectorState: { queuedGames: 142 }, workflowState: {
    phase: "error", message: "Sign in again", stats: { stage: "Steam sign-in" }
  } });
  assert.equal(blocked["Steam sign-in"], "Failed");
  assert.equal(blocked["Failure reason"], "Sign in again");
  assert.equal(blocked["Checks remaining"], 142);
  assert.equal(blocked["Already owned"], "—");
  assert.deepEqual(state.posts.map(p => p.id), ids);
  assert(state.posts.every(p => p.text && p.fromEmbed));
  const initial = report(state);
  console.log(initial.rows);
  assert.equal(initial.games.length, new Set(state.posts.flatMap(p => p.steamLinks)).size);
  const saved = { ...post, steamLinks: ["1", "2", "3", "4"].map(n => "https://store.steampowered.com/app/100" + n + "/") };
  const rows = report({
    posts: [saved, saved],
    steamCheckHistory: { 1001: [{owned:true}], 1002: [{owned:false, checkedAt:"2026-01-01"}], 1003: [{owned:false}], 9999: [{owned:true}] },
    candidates: [{appId:"1002", owned:true, libraryCheckedAt:"2026-01-02"}],
    steamClaimHistory: { "1002:9": [{accepted:true}], "1003:7": [{accepted:true}] }
  }).rows;
  assert.equal(rows["Steam games checked"], "3 / 4");
  assert.equal(rows["Games already owned"], 1);
  assert.equal(rows["Games added and verified"], 1);
  assert.equal(rows["Awaiting Steam verification"], 1);
  console.log("Start repaired", ids.length, "posts with", new Set(state.posts.flatMap(p => p.steamLinks)).size, "unique Steam apps");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
