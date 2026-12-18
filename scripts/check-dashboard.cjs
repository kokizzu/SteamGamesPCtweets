"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");
const read = name => fs.readFileSync("firefox-extension/" + name, "utf8");
const dom = new JSDOM(read("popup.html"), { runScripts: "outside-only" });
const { window } = dom;
const el = id => window.document.getElementById(id);
const ids = Array.from({ length: 2239 }, (_, i) => String(4785641 + i));
const state = {
  seeded: true, collectorState: { phase: "done", scrolls: 2110 },
  posts: Array.from({ length: 5150 }, (_, i) => {
    const id = String(100000000 + i);
    return { id, url: "https://x.com/SteamGamesPC/status/" + id, handle: "@SteamGamesPC",
      steamLinks: i < 2506 ? ["https://store.steampowered.com/app/" + ids[i % ids.length] + "/"] : [] };
  }),
  candidates: ids.map(appId => ({ appId, title: "Game " + appId })),
  steamCheckHistory: Object.fromEntries(ids.slice(0, 845).map((id, i) => [id, [{
    checkedAt: new Date(Date.now() - 70000).toISOString(), owned: i < 104 ? true : i < 839 ? false : null,
    eligibilityVersion: i < 109 ? 2 : 1, message: i >= 839 ? "Store unavailable" : "Checked"
  }]])),
  workflowState: { phase: "processing", message: "Checking app 4786480…",
    stats: { appId: "4786480", nextAppId: "4786481", checked: 109, queued: 2239, stage: "Check app" } },
  steamActivity: { operation: "Reading game details", step: "Five-second spacing", since: Date.now(), until: Date.now()+5000 }
};
let busy = true, resumes = 0, done, action, opened = false;
const runtime = {
  getManifest: () => JSON.parse(read("manifest.json")),
  openOptionsPage() { opened = true; },
  onMessage: { addListener() {} },
  async sendMessage(m) {
    if (m.type === "STEAM_STATUS") return { busy };
    assert.equal(m.type, "STEAM_RESUME");
    resumes++;
    return new Promise(resolve => { done = resolve; });
  }
};
const browser = window.browser = {
  runtime, action: { onClicked: { addListener(fn) { action = fn; } } },
  storage: { local: { get: async () => state }, onChanged: { addListener() {} } },
  permissions: { contains: async () => true, request: async () => true }
};
async function main() {
  vm.runInNewContext(read("background.js"), { browser });
  action();
  assert(opened);
  const run = script => vm.runInContext(script, dom.getInternalVMContext());
  run(read("steam-core.js"));
  await run(read("popup.js").replace("void (async () =>", "(async () =>"));
  const resume = el("resume-steam");
  assert(resume.disabled);
  assert(!el("stop-x").disabled);
  assert.equal(el("progress-label").textContent, "109 / 2239 games processed");
  assert.match(el("totals").textContent, /Checks remaining2130/);
  assert.match(el("totals").textContent, /Unresolved check errors6/);
  assert.match(el("queue-next").textContent, /4786480.*4786481/);
  assert.match(el("request-state").textContent, /Five-second spacing/);
  assert.match(el("last-check").textContent, /1m ago/);
  assert.match(el("last-error").textContent, /Store unavailable/);
  const old = state.steamCheckHistory[ids[839]];
  old[0].message = "Old listing error";
  old.push({ owned: false, unavailable: true, eligibilityVersion: 2 });
  await run("renderLinkedReport()");
  assert.match(el("totals").textContent, /Unavailable Store listings1/);
  assert.match(el("totals").textContent, /Unresolved check errors5/);
  assert.doesNotMatch(el("last-error").textContent, /Old listing error/);
  el("linked-details").open = true;
  await run("renderLinkedReport()");
  assert.match(el("linked-games").textContent, /1m ago/);
  assert(el("linked-games").children.length <= 50);
  el("next-games").click();
  assert.match(el("game-range").textContent, /51–100 of 2239/);
  el("game-filter").value = "4786480";
  el("game-filter").dispatchEvent(new window.Event("input"));
  assert.equal(el("linked-games").children.length, 1);
  assert.match(el("linked-games").textContent, /4786480/);
  busy = false;
  await run("renderWorkflowState()");
  assert.match(el("live-steam").textContent, /interrupted/);
  resume.click();
  assert(resume.disabled);
  resume.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resumes, 1);
  done({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  assert(!resume.disabled);
  console.log("Dashboard passed: 5150 posts, 109/2239 processed, 2130 remaining, 6 errors, one Resume.");
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => window.close());
