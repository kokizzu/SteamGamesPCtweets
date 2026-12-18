"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");
const { DOMParser } = new JSDOM("").window;
const STORE = "https://store.steampowered.com";
const id = "5620620";
const game = `<div class="game_area_purchase_game" aria-labelledby="game_area_purchase_section_free_${id}">
  <h2 id="game_area_purchase_section_free_${id}">Play Game Name</h2>
  <div class="game_purchase_action"><div class="game_purchase_price price">Free To Play</div>
  <a href="javascript:AddFreeLicense( 98456, &quot;Game Name&quot; );"><span>Add to Library</span></a></div></div>`;
const page = body => `<div id="game_area_purchase">${body}</div>`;
const state = {};
let listener, claims = 0, pages = 0, replay;
let unavailableChecks = 0;
const browser = {
  runtime: { onMessage: { addListener(fn) { listener = fn; } } },
  storage: { local: {
    get: async () => structuredClone(state),
    set: async values => Object.assign(state, structuredClone(values))
  } }
};
async function fetch(input, options) {
  const url = new URL(input);
  if (url.pathname === "/") return { ok: true, text: async () =>
    'g_sessionID="fixture"; g_AccountID=789; g_strCountryCode="US";' };
  if (url.pathname === "/dynamicstore/userdata/") return { ok: true, json: async () =>
    ({ rgOwnedApps: claims ? [id] : [], rgOwnedPackages: [] }) };
  if (replay && url.pathname === "/api/appdetails/") {
    const app = url.searchParams.get("appids");
    replay.push(app);
    return { ok: true, json: async () => ({ [app]: { success: true, data: { type: "game", is_free: false } } }) };
  }
  if (url.pathname === "/api/appdetails/") {
    const app = url.searchParams.get("appids");
    if (["4851270", "8003", "8004"].includes(app)) {
      if (app === "4851270") unavailableChecks++;
      return { ok: true, json: async () => ({ [app]: app === "8004" ?
        { success: true, data: { type: "game", is_free: false } } : { success: false } }) };
    }
  }
  if (url.pathname === "/app/4851270/") return { ok: true, redirected: true, url: STORE + "/" };
  if (url.pathname === "/app/8003/") return { ok: true, redirected: true, url: STORE + "/agecheck/app/8003/" };
  if (url.pathname === "/api/appdetails/") return { ok: true, json: async () =>
    ({ [id]: { success: true, data: { type: "game", is_free: true, release_date: { coming_soon: false }, package_groups: [] } } }) };
  if (url.pathname === `/app/${id}/`) {
    assert.equal(options.credentials, "include");
    pages++;
    return { ok: true, url: url.href, text: async () => '<script>g_AccountID=789;</script>' + page(game) };
  }
  assert.equal(url.pathname, "/freelicense/addfreelicense/98456");
  assert.equal(options.method, "POST");
  claims++;
  return { status: 200, text: async () => "[]" };
}
const context = vm.createContext({ browser, fetch, DOMParser, URL, URLSearchParams,
  navigator: { locks: { request: (_, work) => work() } }, setTimeout: fn => fn() });
for (const file of ["steam-core.js", "background.js"]) {
  vm.runInContext(fs.readFileSync("firefox-extension/" + file, "utf8"), context);
}
async function main() {
  const parse = context.SteamGamesSteam.storePackages;
  assert.equal(parse(id, page(game))[0].packageId, "98456");
  for (const invalid of [game.replaceAll(id, "9999"), game.replace("Free To Play", "$9.99"),
    game.replace("Add to Library", "Play Game"), game.replace("98456", "[98456, 999]"),
    game.replace("AddFreeLicense", "AddToCart"), game + game.replace("98456", "98457"),
    game.replace("Play Game Name", "Free Weekend"), game.replace("98456", "0")]) {
    assert.equal(parse(id, page(invalid)).length, 0, invalid);
  }
  const source = "2131354810356297736";
  state.posts = [{ id: source, handle: "@SteamGamesPC", url: "https://x.com/SteamGamesPC/status/" + source,
    steamLinks: [id, "8001", "8002"].map(n => STORE + "/app/" + n + "/") }];
  state.steamCheckHistory = { [id]: [{owned:false, claimable:false}], "8001":[{owned:true}], "8002":[{owned:false, claimable:false}] };
  state.steamClaimHistory = { "8002:500": [{accepted:true}] };
  state.candidates = [{appId:"8002",owned:true}];
  const resume = () => listener({ type: "STEAM_RESUME" }, {});
  const result = await resume();
  assert.equal(result.verified, 1, result.message);
  await resume();
  assert.equal(pages, 1);
  assert.equal(claims, 1);
  assert.equal(state.steamCheckHistory[id].length, 2);
  assert.equal(state.steamCheckHistory["8001"].length, 1);
  assert.equal(state.steamCheckHistory["8002"].length, 1);
  console.log("Store controls and one-time skip migration passed.");
  state.posts[0].steamLinks = ["4851270", "8003", "8004"].map(n => STORE + "/app/" + n + "/");
  state.steamCheckHistory["4851270"] = [{ owned: null, message: "Steam Store has no public details for app 4851270." }];
  await new Promise(resolve => setTimeout(resolve, 5));
  await resume();
  assert.equal(state.steamCheckHistory["4851270"].at(-1).unavailable, true);
  assert.equal(state.steamCheckHistory["8003"].at(-1).owned, null, "age redirect stays retryable");
  assert.equal(state.steamCheckHistory["8004"].at(-1).owned, false, "queue continued");
  await new Promise(resolve => setTimeout(resolve, 5));
  await resume();
  assert.equal(unavailableChecks, 1);
  assert.equal(claims, 1, "no additional claims");
  console.log("4851270 skipped once, ambiguous redirect retryable, next game checked.");
  if (process.env.EXPORT_FILE) {
    const snapshot = JSON.parse(fs.readFileSync(process.env.EXPORT_FILE, "utf8"));
    const saved = snapshot.candidates.filter(c => !c.claimHistory?.length && c.checkHistory?.length &&
      (c.owned === true || (c.owned === false && !c.claimable)));
    const expected = saved.filter(c => !c.owned && !c.checkHistory.at(-1).eligibilityVersion);
    const ids = new Set(saved.map(c => c.appId));
    state.posts = snapshot.posts.map(p => ({ ...p, steamLinks: (p.steamLinks || []).filter(link =>
      ids.has(link.split("/")[4])) }));
    state.candidates = saved;
    state.steamCheckHistory = Object.fromEntries(saved.map(c => [c.appId, c.checkHistory]));
    state.steamClaimHistory = {};
    replay = [];
    claims = 0;
    const first = await resume();
    assert.ok(first.ok, first.message);
    assert.deepEqual(replay.slice().sort(), expected.map(c => c.appId).sort());
    await new Promise(resolve => setTimeout(resolve, 5));
    const second = await resume();
    assert.equal(second.checked, 0, second.message);
    assert.equal(replay.length, expected.length);
    assert.equal(claims, 0);
    console.log("Export replay with simulated metadata:", saved.length, "saved results,", replay.length, "rechecked once.");
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
