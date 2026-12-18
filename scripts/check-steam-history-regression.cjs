"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const STORE = "https://store.steampowered.com";
const APP_ID = "5000";
const PACKAGE_ID = "9001";
const STATUS_ID = "2131354810356297736";
const projectRoot = path.resolve(__dirname, "..");

function response({ status = 200, url = "", text = "", json = null }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    async text() { return text; },
    async json() { return json; }
  };
}

async function main() {
  let owned = false;
  let appDetailsCalls = 0;
  let claimCalls = 0;
  let libraryCalls = 0;
  let throttle = false;
  let timeoutClaim = false;
  let countryMarkup = '<div data-config="{&quot;COUNTRY&quot;:&quot;ID&quot;}"></div>';
  const detailsRequests = [];
  const starts = [];
  let now = Date.now();
  const initialTime = now;
  let lock = Promise.resolve();
  const navigator = { locks: { request(_name, work) {
    const result = lock.then(work);
    lock = result.catch(() => {});
    return result;
  } } };
  const state = {
    posts: [{
      id: STATUS_ID,
      handle: "@SteamGamesPC",
      url: `https://x.com/SteamGamesPC/status/${STATUS_ID}`,
      text: "A free Steam game",
      steamLinks: [`${STORE}/app/${APP_ID}/fixture-game/`]
    }],
    candidates: []
  };
  const browser = {
    storage: {
      local: {
        async get(keys) {
          if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, state[key]]));
          if (typeof keys === "string") return { [keys]: state[keys] };
          return { ...state };
        },
        async set(values) { Object.assign(state, values); }
      }
    }
  };
  const fetch = async (input, init = {}) => {
    starts.push(now);
    const url = String(input);
    if (url === `${STORE}/?l=english`) {
      if (countryMarkup === "signed-out") return response({ text: "Sign in" });
      return response({ text: 'var g_sessionID = "fixture-session"; var g_AccountID = 76561197960265728;' + countryMarkup });
    }
    if (url === `${STORE}/dynamicstore/userdata/`) {
      libraryCalls += 1;
      return response({ json: { rgOwnedApps: owned ? [APP_ID] : [], rgOwnedPackages: [] } });
    }
    if (url.startsWith(`${STORE}/api/appdetails/`)) {
      if (throttle) return { status: 429, ok: false, headers: { get: () => "120" } };
      detailsRequests.push({ country: new URL(url).searchParams.get("cc"), credentials: init.credentials });
      if (/500[12]|appids=8\d{3}/.test(url)) return response({ json: {
        [new URL(url).searchParams.get("appids")]: { success: true, data: { name: "Paid", type: "game", packages: [], package_groups: [] } }
      } });
      appDetailsCalls += 1;
      return response({ json: {
        [APP_ID]: {
          success: true,
          data: {
            name: "Fixture Free Game",
            type: "game",
            is_free: false,
            packages: [PACKAGE_ID],
            release_date: { coming_soon: false },
            package_groups: [{
              subs: [{ packageid: PACKAGE_ID, price_in_cents: 0, is_free_license: true, option_text: "Free license" }]
            }]
          }
        }
      } });
    }
    if (url === `${STORE}/freelicense/addfreelicense/${PACKAGE_ID}` && init.method === "POST") {
      claimCalls += 1;
      if (timeoutClaim) throw Object.assign(new Error("Timed out"), { name: "TimeoutError" });
      owned = true;
      return response({ url, text: "[]" });
    }
    throw new Error(`Unexpected fixture request to ${new URL(url).origin}${new URL(url).pathname}`);
  };

  const context = vm.createContext({ browser, fetch, URL, URLSearchParams, console, navigator,
    AbortSignal: { timeout(ms) { assert.equal(ms, 30000); return {}; } },
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) { now += delay; callback(); }
  });
  const corePath = path.join(projectRoot, "firefox-extension", "steam-core.js");
  vm.runInContext(fs.readFileSync(corePath, "utf8"), context, { filename: corePath });

  let listener;
  browser.runtime = { onMessage: { addListener(fn) { listener = fn; } } };
  vm.runInContext(fs.readFileSync(path.join(projectRoot, "firefox-extension", "background.js"), "utf8"), context);
  const sender = { url: "https://x.com/SteamGamesPC", tab: { id: 7 } };
  const live = { type: "X_LINKS", appIds: [APP_ID], scanId: "live" };
  const firstBatch = listener(live, sender);
  const panel = { tab: { id: 8 }, url: "moz-extension://test/popup.html" };
  browser.runtime.getURL = path => "moz-extension://test/" + path;
  assert.equal((await listener({type:"STEAM_STATUS"}, panel)).busy, true);
  assert.equal((await listener({type:"STEAM_RESUME"}, panel)).busy, true);
  const duplicate = listener(live, sender);
  state.posts[0].steamLinks.push(`${STORE}/app/5001/`);
  const later = listener({ ...live, appIds: ["5001", APP_ID] }, sender);
  const first = await firstBatch;
  assert.equal(first.ok, true, first.message);
  assert.equal(detailsRequests[0].country, "ID");
  await duplicate;
  assert.equal((await later).checked, 1);
  assert.equal(state.steamCheckHistory["5001"].length, 1);
  assert.equal(libraryCalls, 2, "later discoveries reuse the refreshed library");
  const stats = state.workflowState.stats;
  assert.equal(stats.region, "ID");
  assert.equal(stats.checked, 2);
  assert.equal(stats.skipped, 1);
  assert.equal(stats.attempted, 1);
  assert.equal(stats.verified, 1);
  assert.equal(stats.pending, 0);
  assert.equal(stats.libraryApps, 1);
  await listener({ type: "X_COLLECTION_DONE", scanId: "live" }, sender);
  assert.equal(state.steamCheckHistory[APP_ID].length, 1, "live duplicates and completion do not recheck a game");
  assert.equal(first.ok, true, "the automatic all-history workflow completes");
  assert.equal(first.claimed, 1, "one verified zero-cost license is claimed automatically");
  assert.equal(first.verified, 1, "the accepted claim is confirmed in the refreshed library");
  assert.equal(claimCalls, 1, "the automatic workflow sends one claim request");

  const second = await vm.runInContext('globalThis.SteamGamesSteam.runAutoWorkflow("")', context);
  assert.equal(second.ok, true, "a later run checks the existing candidate");
  assert.equal(second.owned, 1, "the later run sees the game in the library");
  assert.equal(claimCalls, 1, "a repeated run does not resend the claim");
  assert.equal(appDetailsCalls, 1, "cached Store details avoid a repeat app-details request");
  assert.equal(libraryCalls, 3, "ownership is refreshed once per run and once after the accepted claim");

  const checkHistory = state.steamCheckHistory[APP_ID];
  const claimHistory = state.steamClaimHistory[`${APP_ID}:${PACKAGE_ID}`];
  assert.equal(checkHistory.length, 2, "both app checks are kept in per-app history");
  assert.equal(checkHistory[1].owned, true, "the latest check history records ownership");
  assert.equal(checkHistory[1].metadataCacheHit, true, "the later check records its cache hit");
  assert.equal(claimHistory.length, 1, "the successful claim attempt remains in history");
  assert.equal(claimHistory[0].accepted, true, "claim history records Steam's acceptance");
  assert.equal(state.candidates[0].owned, true, "the saved candidate shows verified ownership");
  countryMarkup = "";
  const missing = await context.SteamGamesSteam.runAutoWorkflow("", [APP_ID]);
  assert.equal(missing.checked, 1, "missing country must not block ownership checks");
  assert.equal(missing.owned, 1);
  assert.equal(state.workflowState.stats.region, "Store default");
  assert.equal(state.workflowState.stats.alreadyOwned, 1);
  assert.deepEqual(detailsRequests.at(-1), { country: null, credentials: "include" });
  assert.equal(claimCalls, 1, "no duplicate claim when country is missing");
  countryMarkup = 'var g_strCountryCode = "US";';
  assert.equal((await context.SteamGamesSteam.readSteamSession()).country, "US");
  countryMarkup = "signed-out";
  const failed = await context.SteamGamesSteam.runAutoWorkflow("", [APP_ID]);
  assert.equal(failed.ok, false);
  assert.equal(state.workflowState.stats.stage, "Steam sign-in");
  assert.equal(state.workflowState.stats.checked, 0);
  countryMarkup = "";
  assert.equal(starts[0], initialTime, "first Steam request starts immediately");
  assert(starts.slice(1).every((start, i) => start - starts[i] >= 5000), "space every Steam request by five seconds");
  await Promise.all([context.SteamGamesSteam.readOwnedLibrary(), context.SteamGamesSteam.readSteamSession()]);
  assert.equal(starts.at(-1) - starts.at(-2), 5000, "concurrent callers share the same delay");
  await assert.rejects(context.SteamGamesSteam.steamFetch(STORE + "/failed"), /Unexpected fixture/);
  await context.SteamGamesSteam.readOwnedLibrary();
  assert.equal(starts.at(-1) - starts.at(-2), 5000, "failed requests count toward the delay");
  console.log("Steam pacing passed for", starts.length, "requests with a simulated clock.");
  now += 48 * 3600000;
  state.posts[0].steamLinks.push(`${STORE}/app/5002/`);
  const resume = { ...live, appIds: [APP_ID, "5001", "5002"], scanId: "restart" };
  throttle = true;
  await listener(resume, sender);
  assert.equal(state.workflowState.phase, "cooldown");
  assert.equal(state.workflowState.stats.checked, 2);
  assert.equal(state.workflowState.stats.queued, 3);
  assert.equal(state.steamCheckHistory["5002"], undefined);
  const before = starts.length;
  const restart = () => {
    vm.runInContext(fs.readFileSync(corePath, "utf8"), context);
    vm.runInContext(`(() => { ${fs.readFileSync(path.join(projectRoot, "firefox-extension", "background.js"), "utf8")} })()`, context);
  };
  restart();
  await listener(resume, sender);
  assert.equal(starts.length, before, "restarting cannot bypass cooldown");
  now += 121000;
  throttle = false;
  state.steamPaused = true;
  restart();
  await listener(resume, sender);
  assert.equal(starts.length, before, "paused queue does not send requests");
  state.steamPaused = false;
  restart();
  await listener(resume, sender);
  assert.equal(state.workflowState.stats.checked, 3);
  assert.equal(state.steamCheckHistory["5001"].length, 2, "completed app not checked after 48 hours");
  assert.equal(state.steamCheckHistory["5002"].length, 1);
  assert.equal(claimCalls, 1);
  const savedIds = Array.from({ length: 142 }, (_, index) => String(8000 + index));
  state.posts[0].steamLinks = savedIds.map(id => `${STORE}/app/${id}/`);
  for (const id of savedIds.slice(0, 57)) state.steamCheckHistory[id] = [{ owned: false, claimable: false, eligibilityVersion: 2 }];
  const startDetails = detailsRequests.length;
  restart();
  throttle = true;
  const resumeSaved = () => listener({ type: "STEAM_RESUME" }, panel);
  const pendingResume = resumeSaved();
  assert.equal((await resumeSaved()).busy, true);
  await pendingResume;
  assert.equal((await listener({type:"STEAM_STATUS"}, panel)).busy, false);
  assert.equal(state.workflowState.stats.checked, 57);
  assert.equal(state.workflowState.stats.queued, 142);
  throttle = false;
  now += 121000;
  restart();
  assert.equal((await resumeSaved()).checked, 85);
  assert.equal(detailsRequests.length - startDetails, 85);
  assert.equal(state.workflowState.stats.checked, 142);
  const total = starts.length;
  restart();
  await resumeSaved();
  assert.equal(starts.length, total, "a completed queue makes no further Steam requests");
  console.log("Saved queue resumed at 57/142, checked only 85, then sent zero requests on restart.");
  state.posts[0].steamLinks = [STORE + "/app/" + APP_ID + "/"];
  state.steamCheckHistory = {};
  state.steamClaimHistory = {};
  state.candidates = [];
  owned = false;
  timeoutClaim = true;
  restart();
  await resumeSaved();
  assert.equal(state.workflowState.stats.lastError.message, "Timed out");
  assert.equal(state.steamClaimHistory[APP_ID + ":" + PACKAGE_ID].at(-1).state, "pending");
  const afterTimeout = claimCalls;
  now += 600000;
  restart();
  await resumeSaved();
  assert.equal(claimCalls, afterTimeout, "a timed-out claim must not be sent again");

  console.log("Steam history regression passed: automatic claim, ownership verification, cached details, and persistent check/claim history.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
