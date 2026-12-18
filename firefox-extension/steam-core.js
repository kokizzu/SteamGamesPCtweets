(() => {
  const STORE = "https://store.steampowered.com";
  const CHECK_HISTORY_KEY = "steamCheckHistory";
  const CLAIM_HISTORY_KEY = "steamClaimHistory";
  const METADATA_TTL_MS = 24 * 60 * 60 * 1000;
  const METADATA_ERROR_TTL_MS = 60 * 60 * 1000;
  const RETRY_MS = 5 * 60 * 1000;
  let activeScan = null;
  function interruption(phase, message) {
    return Object.assign(new Error(message), { phase });
  }

  async function checkPause() {
    const { steamPaused, steamRetryAt, steamRunId } = await browser.storage.local.get(["steamPaused", "steamRetryAt", "steamRunId"]);
    if (activeScan && (steamPaused || (steamRunId && activeScan.runId !== steamRunId))) {
      throw interruption("paused", "Steam paused. Start resumes unfinished games.");
    }
    if (steamRetryAt > Date.now()) {
      throw interruption("cooldown", `Steam throttled requests. Resume after ${new Date(steamRetryAt).toLocaleString()}.`);
    }
  }
  const HISTORY_LIMIT = 50;
  const ELIGIBILITY_VERSION = 2;
  let workflowRunning = false;
  const STEAM_INTERVAL_MS = 5000;
  const REQUEST_TIMEOUT = 30000;

  function needsRecheck(check) {
    return check?.owned === false && !check.claimable && (check.eligibilityVersion || 1) < ELIGIBILITY_VERSION;
  }

  // The popup and background page share the extension origin and this lock.
  async function steamFetch(input, options) {
    const { origin, pathname } = new URL(input);
    if (origin !== STORE) throw new Error("Expected a Steam Store URL.");
    const operation = pathname === "/" ? "Checking sign-in" :
      pathname.startsWith("/dynamicstore/") ? "Reading library" :
      pathname.startsWith("/app/") ? "Inspecting Store page" :
      pathname.startsWith("/freelicense/") ? "Requesting free license" : "Reading game details";
    const activity = (step, until = 0) => workflowRunning && browser.storage.local.set({
      steamActivity: { operation, step, since: Date.now(), until }
    });
    await activity("Waiting for the Steam request slot");
    return navigator.locks.request("steam-store-request", async () => {
      const { steamNextRequestAt = 0 } = await browser.storage.local.get("steamNextRequestAt");
      const wait = Math.min(STEAM_INTERVAL_MS, steamNextRequestAt - Date.now());
      if (wait > 0) {
        await activity("Five-second spacing", Date.now() + wait);
        await new Promise(resolve => setTimeout(resolve, wait));
      }
      await checkPause();
      await activity("Waiting for Steam", Date.now() + REQUEST_TIMEOUT);
      const nextStart = Date.now() + STEAM_INTERVAL_MS;
      try {
        const response = await fetch(input, { ...options, signal: globalThis.AbortSignal?.timeout(REQUEST_TIMEOUT) });
        if (response.status === 429) {
          const header = response.headers?.get("Retry-After");
          const retry = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
          const steamRetryAt = retry > Date.now() ? retry : Date.now() + RETRY_MS;
          await browser.storage.local.set({ steamRetryAt });
          throw interruption("cooldown", `Steam throttled requests. Resume after ${new Date(steamRetryAt).toLocaleString()}.`);
        }
        return response;
      } finally {
        await browser.storage.local.set({ steamNextRequestAt: nextStart });
      }
    });
  }

  function idsFromLibraryField(value) {
    if (Array.isArray(value)) return new Set(value.map((item) => String(item)).filter((item) => /^\d+$/.test(item)));
    if (value && typeof value === "object") return new Set(Object.keys(value).filter((item) => /^\d+$/.test(item)));
    return new Set();
  }

  async function readSteamSession() {
    const response = await steamFetch(`${STORE}/?l=english`, { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new Error(`Steam session check failed (${response.status}).`);
    const html = await response.text();
    const sessionId = html.match(/g_sessionID\s*=\s*["']([^"']+)["']/)?.[1] || "";
    const accountId = html.match(/g_AccountID\s*=\s*["']?(\d+)/)?.[1] ||
      html.match(/data-userinfo=["'][^"']*"?accountid["']?\s*:\s*["']?(\d+)/i)?.[1] || "";
    const config = html.replace(/&(?:quot|#0*34|#x0*22);/gi, '"');
    const country = (config.match(/g_strCountryCode\s*=\s*["']([A-Z]{2})["']/i)?.[1] ||
      config.match(/\bCOUNTRY\b["']?\s*:\s*["']([A-Z]{2})["']/i)?.[1] ||
      config.match(/"country_code"\s*:\s*"([A-Z]{2})"/i)?.[1] || "").toUpperCase();
    if (!sessionId || !accountId || accountId === "0") {
      throw new Error("Steam is not signed in on this Firefox profile. Sign in at store.steampowered.com, then retry.");
    }
    return { sessionId, country, accountId };
  }

  async function readOwnedLibrary() {
    const response = await steamFetch(`${STORE}/dynamicstore/userdata/`, { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new Error(`Steam library check failed (${response.status}).`);
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("Steam did not return account library data. Confirm you are signed in.");
    }
    const hasOwnershipList = (value) => Array.isArray(value) || (value !== null && typeof value === "object");
    if (!data || (!hasOwnershipList(data.rgOwnedApps) && !hasOwnershipList(data.rgOwnedPackages))) {
      throw new Error("Steam's library response did not include ownership lists.");
    }
    return {
      apps: idsFromLibraryField(data.rgOwnedApps),
      packages: idsFromLibraryField(data.rgOwnedPackages)
    };
  }

  function eligibleFreePackages(data) {
    const groups = Array.isArray(data.package_groups) ? data.package_groups : [];
    const subscriptions = groups.flatMap((group) => Array.isArray(group.subs) ? group.subs : []);
    const unique = new Map();
    for (const sub of subscriptions) {
      const packageId = String(sub.packageid || "");
      const price = sub.price_in_cents_with_discount ?? sub.price_in_cents;
      const freeLicense = sub.is_free_license === true || sub.is_free_license === 1 || sub.is_free_license === "1";
      if (/^\d+$/.test(packageId) && Number(packageId) > 0 && freeLicense && (price === 0 || price === "0")) {
        unique.set(packageId, { packageId, label: String(sub.option_text || sub.name || "Free license") });
      }
    }
    return [...unique.values()];
  }

  function compactMetadata(data) {
    return {
      title: String(data.name || ""),
      type: String(data.type || "unknown"),
      isFree: Boolean(data.is_free),
      comingSoon: Boolean(data.release_date?.coming_soon),
      packageIds: Array.isArray(data.packages) ? data.packages.map(String).filter((id) => /^\d+$/.test(id)) : [],
      eligiblePackages: eligibleFreePackages(data)
    };
  }

  function storePackages(appId, html) {
    if (!/^\d{4,12}$/.test(appId)) return [];
    const doc = new DOMParser().parseFromString(html, "text/html");
    const section = "game_area_purchase_section_free_" + appId;
    const blocks = doc.querySelectorAll('#game_area_purchase .game_area_purchase_game[aria-labelledby="' + section + '"]');
    if (blocks.length !== 1) return [];
    const block = blocks[0];
    if (!block.querySelector("#" + section) || /free weekend|limited time|trial|play for free until/i.test(block.textContent)) return [];
    const actions = block.querySelectorAll(".game_purchase_action");
    if (actions.length !== 1) return [];
    const prices = actions[0].querySelectorAll(".game_purchase_price");
    if (prices.length !== 1 || !/^free(?:\s+to\s+play)?$/i.test(prices[0].textContent.trim())) return [];
    const buttons = [...actions[0].querySelectorAll("a,button")].filter(node =>
      /^add to library$/i.test(node.textContent.trim().replace(/\s+/g, " ")));
    if (buttons.length !== 1 || buttons[0].closest('[hidden],[disabled],[aria-disabled="true"]')) return [];
    const button = buttons[0];
    // Read only a literal single package ID. Never execute script from Store HTML.
    const call = button.getAttribute("onclick") || button.getAttribute("href") || "";
    const match = call.trim().match(/^(?:javascript:\s*)?(?:return\s+)?AddFreeLicense\(\s*(['"]?)([1-9]\d{0,11})\1\s*(?:,\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))?\s*\)\s*;?\s*(?:return false;?)?$/i);
    if (!match) return [];
    return [{ packageId: match[2], label: "Free to Play · Add to Library", source: "store-page" }];
  }

  async function readStorePackages(appId, accountId) {
    const response = await steamFetch(STORE + "/app/" + appId + "/?l=english", {
      credentials: "include", cache: "no-store"
    });
    if (!response.ok) throw new Error("Steam Store page unavailable (" + response.status + ").");
    const url = new URL(response.url);
    if (url.origin !== STORE || !url.pathname.startsWith("/app/" + appId + "/")) {
      throw new Error("Steam redirected the game page. Check sign-in or age settings.");
    }
    const html = await response.text();
    const pageAccount = html.match(/g_AccountID\s*=\s*["']?(\d+)/)?.[1];
    if (pageAccount && pageAccount !== accountId) {
      throw new Error("Steam Store account changed or signed out. Sign in again and resume.");
    }
    if (!html.includes("game_area_purchase")) throw new Error("Steam purchase section unavailable.");
    return storePackages(appId, html);
  }

  async function fetchAppDetails(appId, country) {
    const url = new URL(`${STORE}/api/appdetails/`);
    url.searchParams.set("appids", String(appId));
    if (country) url.searchParams.set("cc", country);
    url.searchParams.set("l", "english");
    const response = await steamFetch(url, { credentials: country ? "omit" : "include", cache: "no-store" });
    if (!response.ok) throw new Error(`Steam Store details failed for ${appId} (${response.status}).`);
    const payload = await response.json();
    const result = payload?.[String(appId)];
    if (result?.success === false && !result.data) {
      // A missing API entry alone can be temporary. Confirm using the signed-in Store.
      const page = await steamFetch(STORE + "/app/" + appId + "/?l=english", {
        credentials: "include", cache: "no-store"
      });
      if (page.ok && page.redirected && page.url === STORE + "/") {
        return compactMetadata({ type: "unavailable" });
      }
      throw new Error("Steam returned no details and could not confirm listing availability. Retry on Resume.");
    }
    if (!result?.success || !result.data) throw new Error(`Steam Store has no public details for app ${appId}.`);
    return compactMetadata(result.data);
  }

  async function getAppMetadata(appId, country, forceRefresh = false) {
    const key = String(appId);
    // An implicit region can differ across sessions. Never share its offers via the country cache.
    if (!country) {
      const metadata = await fetchAppDetails(key, "");
      return { ...metadata, checkedAt: Date.now(), cacheHit: false };
    }
    const cacheKey = `steamMetadata:${country}:${key}`;
    const state = await browser.storage.local.get(cacheKey);
    const cached = state[cacheKey];
    const cacheAge = Date.now() - Number(cached?.checkedAt || 0);
    const legacyMissing = cached?.error === `Steam Store has no public details for app ${appId}.`;
    if (!forceRefresh && !legacyMissing && cached?.country === country && !cached.error?.includes("(429)") && cacheAge >= 0 &&
        cacheAge < (cached.error ? METADATA_ERROR_TTL_MS : METADATA_TTL_MS)) {
      if (cached.error) throw new Error(`${cached.error} (cached; retry after the short cache expires).`);
      return { ...cached, cacheHit: true };
    }
    try {
      const metadata = await fetchAppDetails(key, country);
      const entry = { ...metadata, country, checkedAt: Date.now() };
      await browser.storage.local.set({ [cacheKey]: entry });
      return { ...entry, cacheHit: false };
    } catch (error) {
      if (error.phase) throw error;
      await browser.storage.local.set({ [cacheKey]: { error: error.message, country, checkedAt: Date.now() } });
      throw error;
    }
  }

  function appIsOwned(appId, metadata, library) {
    return library.apps.has(String(appId)) || metadata.packageIds.some((id) => library.packages.has(String(id)));
  }

  function sourceIsAccountPost(candidate) {
    if (!/^\d+$/.test(String(candidate.sourceStatusId || "")) || !candidate.sourceUrl) return false;
    try {
      const url = new URL(candidate.sourceUrl);
      return url.hostname === "x.com" &&
        url.pathname.toLowerCase() === `/steamgamespc/status/${candidate.sourceStatusId}`.toLowerCase();
    } catch {
      return false;
    }
  }

  function sourceIsInScope(candidate, targetId) {
    if (!targetId) return true;
    try {
      return BigInt(candidate.sourceStatusId) <= BigInt(targetId);
    } catch {
      return false;
    }
  }

  async function appendCheckHistory(candidate, result) {
    const appId = String(candidate.appId);
    const state = await browser.storage.local.get(CHECK_HISTORY_KEY);
    const history = state[CHECK_HISTORY_KEY] || {};
    const entries = Array.isArray(history[appId]) ? history[appId] : [];
    entries.push({
      eligibilityVersion: ELIGIBILITY_VERSION,
      unavailable: result.type === "unavailable" && result.owned === false,
      storePageChecked: Boolean(result.storePageChecked),
      checkedAt: result.libraryCheckedAt || new Date().toISOString(),
      owned: typeof result.owned === "boolean" ? result.owned : null,
      claimable: Boolean(result.claimable),
      title: String(result.title || candidate.title || `Steam app ${appId}`),
      message: String(result.message || ""),
      metadataCheckedAt: String(result.metadataCheckedAt || ""),
      metadataCacheHit: result.metadataCacheHit === true,
      sourceStatusId: String(candidate.sourceStatusId || "")
    });
    history[appId] = entries.slice(-HISTORY_LIMIT);
    await browser.storage.local.set({ [CHECK_HISTORY_KEY]: history });
    return history[appId].length;
  }

  async function inspectCandidate(candidate, context, forceRefresh = false) {
    let metadata;
    let storePageChecked = false;
    try {
      metadata = await getAppMetadata(candidate.appId, context.country, forceRefresh || candidate.type === "unavailable");
      storePageChecked = metadata.type === "unavailable" && !metadata.cacheHit;
      if (metadata.type === "game" && metadata.isFree && !metadata.comingSoon &&
          !metadata.eligiblePackages.length && !appIsOwned(candidate.appId, metadata, context.library)) {
        const packages = await readStorePackages(candidate.appId, context.accountId);
        storePageChecked = true;
        metadata.eligiblePackages = packages;
        metadata.packageIds = [...new Set([...metadata.packageIds, ...packages.map(pkg => pkg.packageId)])];
      }
    } catch (error) {
      if (error.phase) throw error;
      const failed = {
        ...candidate,
        owned: null,
        claimable: false,
        message: String(error?.message || error),
        libraryCheckedAt: new Date().toISOString()
      };
      const checkHistoryCount = await appendCheckHistory(candidate, failed);
      if (error && typeof error === "object") error.checkHistoryCount = checkHistoryCount;
      throw error;
    }
    const owned = appIsOwned(candidate.appId, metadata, context.library);
    const isGame = metadata.type === "game";
    const singleFreePackage = metadata.eligiblePackages.length === 1;
    let message;
    if (owned) message = "Already in your Steam account.";
    else if (metadata.type === "unavailable") message = "Unavailable in this Store. Steam redirected the listing to its homepage.";
    else if (metadata.comingSoon) message = "Not yet available on Steam.";
    else if (!isGame) message = `Store type is ${metadata.type}; only games are auto-claimed.`;
    else if (singleFreePackage) message = `Free license verified: ${metadata.eligiblePackages[0].label}.`;
    else if (metadata.eligiblePackages.length > 1) message = "Multiple zero-cost licenses found; skipped to avoid choosing the wrong package.";
    else if (metadata.isFree) message = "Free to Play, but no unambiguous free Add to Library action was found on the Store page.";
    else message = "No verified zero-cost free-license package is available.";
    const result = {
      ...candidate,
      title: metadata.title || candidate.title || `Steam app ${candidate.appId}`,
      type: metadata.type,
      isFree: metadata.isFree,
      storePageChecked,
      packageIds: metadata.packageIds,
      owned,
      claimable: !owned && !metadata.comingSoon && isGame && singleFreePackage,
      eligiblePackages: metadata.eligiblePackages,
      metadataCacheHit: metadata.cacheHit,
      metadataCheckedAt: new Date(metadata.checkedAt).toISOString(),
      libraryCheckedAt: new Date().toISOString(),
      message
    };
    result.checkHistoryCount = await appendCheckHistory(candidate, result);
    return result;
  }

  async function claimFreeLicense(packageId, sessionId) {
    const body = new URLSearchParams({ ajax: "true", sessionid: sessionId });
    const response = await steamFetch(`${STORE}/freelicense/addfreelicense/${encodeURIComponent(packageId)}`, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body
    });
    const text = await response.text();
    if (response.url && !response.url.startsWith(`${STORE}/`)) throw new Error("Steam redirected the claim request; success was not recorded.");
    if (response.status === 200 && text.trim() === "[]") return { accepted: true, message: "Steam accepted the free-license request." };
    let code = 0;
    try {
      const result = JSON.parse(text);
      code = Number(result?.purchaseresultdetail ?? result?.purchase_result_detail);
    } catch {
      // Keep the response body out of local logs and UI.
    }
    if (code === 9) return { accepted: false, message: "Steam reports this app is already owned." };
    if (code === 24) return { accepted: false, message: "Steam says the base game is required." };
    throw new Error(code ? `Steam rejected the free-license request (code ${code}).` : "Steam did not confirm the free-license request.");
  }

  // Saved post links are the queue. A successful check is its durable checkpoint.
  // A claimable result still needs a claim, or reconciliation with the library.
  async function resumeQueue(scan, stats, ids) {
    const state = await browser.storage.local.get([CHECK_HISTORY_KEY, CLAIM_HISTORY_KEY, "candidates"]);
    const history = state[CHECK_HISTORY_KEY] || {};
    const claims = state[CLAIM_HISTORY_KEY] || {};
    const candidates = new Map((state.candidates || []).map(c => [String(c.appId), c]));
    const accepted = new Set(), uncertain = new Set();
    for (const [key, attempts] of Object.entries(claims)) {
      const id = key.split(":")[0];
      const entries = [].concat(attempts);
      if (entries.some(a => a?.accepted)) accepted.add(id);
      else if (entries.at(-1)?.state === "pending") uncertain.add(id);
    }
    const done = new Set();
    const verify = new Set();
    const recheck = new Set();
    stats.alreadyOwned = stats.skipped = stats.verified = stats.pending = 0;
    for (const id of scan.seen) {
      const check = history[id]?.at(-1);
      if (accepted.has(id) || uncertain.has(id)) {
        if (candidates.get(id)?.owned || check?.owned) stats.verified++;
        else {
          stats.pending++;
          verify.add(id);
        }
      } else if (check?.owned === true || candidates.get(id)?.owned === true) stats.alreadyOwned++;
      else if (check?.owned === false && !check.claimable) {
        if (needsRecheck(check)) {
          recheck.add(id);
          continue;
        }
        stats.skipped++;
      }
      else continue;
      done.add(id);
    }
    stats.checked = done.size;
    scan.recheck = recheck;
    return { remaining: ids.filter(id => !done.has(id)), verify };
  }

  async function runAutoWorkflow(targetId = "", onlyAppIds = null, scan = null) {
    targetId = String(targetId || "");
    if (targetId && !/^\d{8,24}$/.test(targetId)) return { ok: false, message: "Invalid X history boundary." };
    if (workflowRunning) return { ok: false, message: "The Steam check is already running." };
    workflowRunning = true;
    activeScan = scan;
    const startedAt = Date.now();
    const stats = scan?.stats || {
      checked: 0, errors: 0, cached: 0, alreadyOwned: 0, skipped: 0,
      eligible: 0, suppressed: 0, attempted: 0, accepted: 0, failed: 0,
      verified: 0, pending: 0, queued: 0, rechecked: 0, pages: 0, pageOffers: 0
    };
    if (scan) scan.stats = stats;
    stats.stage = "Steam sign-in";
    stats.queued = scan?.seen.size ?? onlyAppIds?.length ?? 0;
    const setWorkflow = async (state) => {
      if (scan) stats.queued = scan.seen.size;
      await browser.storage.local.set({ steamActivity: null, workflowState: {
        ...state, stats: { ...stats }, targetId, startedAt, updatedAt: Date.now()
      } });
    };

    const recordError = message => {
      stats.lastError = { message, at: Date.now(), appId: stats.appId, stage: stats.stage };
    };
    try {
      let verify = new Set();
      if (scan) {
        const resume = await resumeQueue(scan, stats, onlyAppIds);
        onlyAppIds = resume.remaining;
        verify = resume.verify;
        await checkPause();
        if (!onlyAppIds.length && !verify.size) {
          stats.stage = "Saved progress";
          await setWorkflow({ phase: "done", message: `${stats.checked} games already processed. Waiting for new links.` });
          return { ok: true, checked: 0, claimed: 0 };
        }
      }
      await setWorkflow({ phase: "processing", message: "Checking Steam sign-in…" });
      const session = await readSteamSession();
      if (scan) {
        const { steamQueueAccount } = await browser.storage.local.get("steamQueueAccount");
        if (steamQueueAccount && steamQueueAccount !== session.accountId) {
          throw new Error("Saved progress belongs to another Steam account. Switch back to resume.");
        }
        if (!steamQueueAccount) await browser.storage.local.set({ steamQueueAccount: session.accountId });
      }
      if (scan?.accountId && scan.accountId !== session.accountId) throw new Error("Steam account changed. Restart the scan.");
      stats.region = session.country || "Store default";
      stats.stage = "Load library";
      await setWorkflow({ phase: "processing", message: session.country
        ? `Checking your Steam library (store country ${session.country})…`
        : "Checking your Steam library using the signed-in Store region…", checked: 0, claimed: 0 });
      const library = scan?.library || await readOwnedLibrary();
      stats.libraryApps = library.apps.size;
      stats.libraryPackages = library.packages.size;
      stats.stage = "Match links";
      if (scan) Object.assign(scan, { accountId: session.accountId, library });
      const store = await browser.storage.local.get(["posts", "candidates", CLAIM_HISTORY_KEY]);
      const posts = Array.isArray(store.posts) ? store.posts : [];
      const candidates = Array.isArray(store.candidates) ? store.candidates : [];
      const byAppId = new Map(candidates.map((candidate) => [String(candidate.appId), candidate]));
      for (const id of verify) {
        const candidate = byAppId.get(id);
        if (candidate && appIsOwned(id, { packageIds: candidate.packageIds || [] }, library)) {
          Object.assign(candidate, { owned: true, claimable: false, message: "Ownership verified after resume." });
          stats.pending--;
          stats.verified++;
        }
      }
      const only = Array.isArray(onlyAppIds) ? new Set(onlyAppIds.map(String)) : null;
      const linked = new Set();

      for (const post of posts) {
        if (!/^\d{8,24}$/.test(String(post.id || ""))) continue;
        if ((targetId && BigInt(post.id) > BigInt(targetId)) || post.handle !== "@SteamGamesPC") continue;
        if (!sourceIsAccountPost({ sourceStatusId: String(post.id), sourceUrl: post.url })) continue;
        const urls = [...(post.steamLinks || []), post.text || ""];
        const found = new Set();
        for (const value of urls) {
          const pattern = /(?:^|[\s(])(?:https?:\/\/)?(?:store\.steampowered\.com|steamcommunity\.com)\/(?:app|games)\/(\d+)(?=\/|[?#\s]|$)/ig;
          let match;
          while ((match = pattern.exec(String(value)))) found.add(match[1]);
        }
        for (const appId of found) {
          if (only && !only.has(appId)) continue;
          linked.add(appId);
          const old = byAppId.get(appId);
          const keepOldSource = old && sourceIsAccountPost(old) && sourceIsInScope(old, targetId);
          byAppId.set(appId, {
            ...(old || {}),
            appId,
            title: old?.title || `Steam app ${appId}`,
            sourceStatusId: keepOldSource ? old.sourceStatusId : String(post.id),
            sourceUrl: keepOldSource ? old.sourceUrl : post.url,
            sourceText: keepOldSource ? old.sourceText || post.text || "" : post.text || "",
            owned: old?.owned ?? null,
            claimable: false,
            eligiblePackages: old?.eligiblePackages || [],
            message: "Found in an @SteamGamesPC Steam link; checking ownership and Store data."
          });
        }
      }

      const allCandidates = [...byAppId.values()];
      const candidatesToProcess = allCandidates.filter((candidate) =>
        (!scan || linked.has(String(candidate.appId))) &&
        /^\d{4,12}$/.test(String(candidate.appId || "")) &&
        sourceIsAccountPost(candidate) && sourceIsInScope(candidate, targetId) && (!only || only.has(String(candidate.appId)))
      );
      if (scan?.recheck.size) candidatesToProcess.sort((a, b) =>
        Number(scan.recheck.has(b.appId)) - Number(scan.recheck.has(a.appId)));
      if (!scan) stats.queued = candidatesToProcess.length;
      await browser.storage.local.set({ candidates: allCandidates });
      let checked = 0;
      let claimed = 0;
      const claimHistory = store[CLAIM_HISTORY_KEY] || {};
      const acceptedIds = new Set();

      for (const candidate of candidatesToProcess) {
        await checkPause();
        stats.stage = "Check app";
        stats.appId = candidate.appId;
        stats.nextAppId = candidatesToProcess[checked + 1]?.appId;
        await setWorkflow({ phase: "processing", message: `Checking app ${candidate.appId}…` });
        let checkedCandidate;
        try {
          const retrySkip = scan?.recheck.has(String(candidate.appId)) || false;
          checkedCandidate = await inspectCandidate(candidate, { ...session, library }, retrySkip);
          if (retrySkip) stats.rechecked++;
          if (checkedCandidate.storePageChecked) stats.pages++;
          if (checkedCandidate.eligiblePackages.some(pkg => pkg.source === "store-page")) stats.pageOffers++;
        } catch (error) {
          if (error.phase) throw error;
          checkedCandidate = { ...candidate, owned: null, claimable: false, eligiblePackages: [], message: error.message, libraryCheckedAt: new Date().toISOString() };
        }
        byAppId.set(String(candidate.appId), checkedCandidate);
        checked += 1;
        if (checkedCandidate.owned != null) stats.checked++;
        if (checkedCandidate.owned == null) {
          stats.errors++;
          recordError(checkedCandidate.message);
        }
        else {
          if (checkedCandidate.metadataCacheHit) stats.cached++;
          if (checkedCandidate.owned) stats.alreadyOwned++;
          else if (checkedCandidate.claimable) stats.eligible++;
          else stats.skipped++;
        }

        if (checkedCandidate.claimable && !checkedCandidate.owned && checkedCandidate.eligiblePackages.length === 1) {
          const pkg = checkedCandidate.eligiblePackages[0];
          const attemptKey = `${candidate.appId}:${pkg.packageId}`;
          const storedAttempts = claimHistory[attemptKey];
          const attempts = Array.isArray(storedAttempts) ? storedAttempts : storedAttempts ? [storedAttempts] : [];
          const oldAttempt = attempts[attempts.length - 1];
          if (oldAttempt && (oldAttempt.accepted || oldAttempt.state === "pending" ||
              (oldAttempt.state !== "interrupted" && Date.now() - Number(oldAttempt.at || 0) < RETRY_MS))) {
            stats.suppressed++;
            if (oldAttempt.accepted) {
              stats.pending++;
              acceptedIds.add(String(candidate.appId));
            }
            checkedCandidate.claimable = false;
            checkedCandidate.message = oldAttempt.state === "pending"
              ? "Previous claim outcome unknown. Verify ownership before retrying."
              : oldAttempt.accepted
                ? "A free-license request was already accepted recently; waiting for library verification."
                : "Previous claim failed. Retry after five minutes.";
          } else {
            const attemptAt = Date.now();
            attempts.push({ at: attemptAt, state: "pending", accepted: null, message: "Claim request pending." });
            claimHistory[attemptKey] = attempts.slice(-HISTORY_LIMIT);
            await browser.storage.local.set({ [CLAIM_HISTORY_KEY]: claimHistory });
            stats.stage = "Claim license";
            stats.attempted++;
            await setWorkflow({ phase: "processing", message: `Requesting free license for app ${candidate.appId}…` });
            try {
              const result = await claimFreeLicense(pkg.packageId, session.sessionId);
              claimHistory[attemptKey][claimHistory[attemptKey].length - 1] = {
                at: attemptAt,
                state: "complete",
                accepted: result.accepted,
                message: result.message
              };
              checkedCandidate.message = result.message;
              checkedCandidate.claimable = false;
              if (result.accepted) {
                stats.accepted++;
                stats.pending++;
                claimed += 1;
                acceptedIds.add(String(candidate.appId));
              } else {
                stats.failed++;
                recordError(result.message);
              }
            } catch (error) {
              if (error.phase) {
                Object.assign(claimHistory[attemptKey].at(-1), { state: "interrupted", message: error.message });
                await browser.storage.local.set({ [CLAIM_HISTORY_KEY]: claimHistory });
                stats.checked--;
                throw error;
              }
              recordError(error.message);
              const unknown = error.name === "TimeoutError" || error.name === "AbortError";
              if (unknown) {
                stats.pending++;
                acceptedIds.add(String(candidate.appId));
              } else stats.failed++;
              claimHistory[attemptKey][claimHistory[attemptKey].length - 1] = {
                at: attemptAt,
                state: unknown ? "pending" : "failed",
                accepted: false,
                message: error.message
              };
              checkedCandidate.message = error.message;
              checkedCandidate.claimable = false;
            }
          }
        }
        byAppId.set(String(candidate.appId), checkedCandidate);
        await browser.storage.local.set({
          candidates: [...byAppId.values()],
          [CLAIM_HISTORY_KEY]: claimHistory
        });
        stats.stage = "Checked app";
        await setWorkflow({ phase: "processing", message: `Checked ${checked} of ${candidatesToProcess.length} candidates; ${claimed} free-license request(s) accepted.`, checked, total: candidatesToProcess.length, claimed });
      }

      delete stats.appId;
      if (acceptedIds.size) {
        stats.stage = "Verify additions";
        await setWorkflow({ phase: "processing", message: `Verifying ${acceptedIds.size} Steam additions…` });
      }
      const verifiedLibrary = acceptedIds.size ? await readOwnedLibrary() : library;
      stats.libraryApps = verifiedLibrary.apps.size;
      stats.libraryPackages = verifiedLibrary.packages.size;
      if (scan) scan.library = verifiedLibrary;
      let owned = 0;
      let verified = 0;
      const processedIds = new Set(candidatesToProcess.map((candidate) => String(candidate.appId)));
      const finalCandidates = [...byAppId.values()].map((candidate) => {
        if (!processedIds.has(String(candidate.appId))) return candidate;
        const metadata = { packageIds: candidate.packageIds || [] };
        const isOwned = appIsOwned(candidate.appId, metadata, verifiedLibrary);
        if (isOwned) owned += 1;
        if (isOwned && acceptedIds.has(String(candidate.appId))) {
          verified += 1;
          return { ...candidate, owned: true, claimable: false, message: "In your Steam library; ownership verified." };
        }
        if (acceptedIds.has(String(candidate.appId))) {
          return { ...candidate, owned: isOwned, claimable: false, message: "Request sent. Waiting for ownership verification." };
        }
        if (isOwned) return { ...candidate, owned: true, claimable: false, message: "Already in your Steam account." };
        return { ...candidate, owned: isOwned, claimable: !isOwned && Boolean(candidate.claimable) };
      });
      await browser.storage.local.set({ candidates: finalCandidates });
      stats.verified += verified;
      stats.pending -= verified;
      stats.stage = scan && scan.seen.size > stats.checked ? "Next batch" : "Batch finished";
      const summary = `${checked} checked, ${owned} owned, ${verified} addition(s) verified${claimed > verified ? `, ${claimed - verified} accepted but not yet visible` : ""}.`;
      await setWorkflow({ phase: "done", message: summary, checked, total: candidatesToProcess.length, claimed, owned, verified });
      return { ok: true, checked, claimed, owned, verified };
    } catch (error) {
      if (error.phase !== "paused") recordError(error.message);
      stats.stage = error.phase || stats.stage;
      await setWorkflow({ phase: error.phase || "error", message: error.message, checked: stats.checked, claimed: stats.accepted });
      return { ok: false, message: error.message, reported: true };
    } finally {
      activeScan = null;
      workflowRunning = false;
    }
  }

  globalThis.SteamGamesSteam = {
    isRunning: () => workflowRunning,
    needsRecheck,
    storePackages,
    steamFetch,
    readSteamSession,
    readOwnedLibrary,
    getAppMetadata,
    inspectCandidate,
    appIsOwned,
    claimFreeLicense,
    runAutoWorkflow
  };
})();
