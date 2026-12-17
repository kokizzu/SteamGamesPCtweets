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
    const url = String(input);
    if (url === `${STORE}/?l=english`) {
      return response({ text: 'var g_sessionID = "fixture-session"; var g_AccountID = 76561197960265728; var g_strCountryCode = "US";' });
    }
    if (url === `${STORE}/dynamicstore/userdata/`) {
      libraryCalls += 1;
      return response({ json: { rgOwnedApps: owned ? [APP_ID] : [], rgOwnedPackages: [] } });
    }
    if (url.startsWith(`${STORE}/api/appdetails/`)) {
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
      owned = true;
      return response({ url, text: "[]" });
    }
    throw new Error(`Unexpected fixture request to ${new URL(url).origin}${new URL(url).pathname}`);
  };

  const context = vm.createContext({ browser, fetch, URL, URLSearchParams, console });
  const corePath = path.join(projectRoot, "firefox-extension", "steam-core.js");
  vm.runInContext(fs.readFileSync(corePath, "utf8"), context, { filename: corePath });

  const first = await vm.runInContext('globalThis.SteamGamesSteam.runAutoWorkflow("")', context);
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

  console.log("Steam history regression passed: automatic claim, ownership verification, cached details, and persistent check/claim history.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
