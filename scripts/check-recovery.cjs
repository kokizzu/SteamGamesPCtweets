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
    tabs: { query: async () => [{ id: 7, ...sender }], sendMessage: async (_, m) => { started = m.type === "X_START"; } },
    scripting: { executeScript: async () => {} }
  };
  await vm.runInNewContext(popup + "\nstartXCollection()", {
    browser, URL, document: { getElementById: () => ({}) }, fetch: async () => ({ json: async () => local })
  });
  assert(started);
  assert.deepEqual(state.posts.map(p => p.id), ids);
  assert(state.posts.every(p => p.text && p.fromEmbed));
  console.log("Start repaired", ids.length, "posts with", new Set(state.posts.flatMap(p => p.steamLinks)).size, "unique Steam apps");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
