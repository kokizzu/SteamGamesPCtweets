(() => {
  const STORE = "https://store.steampowered.com";
  const CHECK_HISTORY_KEY = "steamCheckHistory";
  const CLAIM_HISTORY_KEY = "steamClaimHistory";
  const METADATA_TTL_MS = 24 * 60 * 60 * 1000;
  const METADATA_ERROR_TTL_MS = 60 * 60 * 1000;
  const CLAIM_RETRY_TTL_MS = 24 * 60 * 60 * 1000;
  const HISTORY_LIMIT = 50;
  let workflowRunning = false;
  const STEAM_INTERVAL_MS = 5000;

  // The popup and background page share the extension origin and this lock.
  async function steamFetch(input, options) {
    if (new URL(input).origin !== STORE) throw new Error("Expected a Steam Store URL.");
    return navigator.locks.request("steam-store-request", async () => {
      const { steamNextRequestAt = 0 } = await browser.storage.local.get("steamNextRequestAt");
      const wait = Math.min(STEAM_INTERVAL_MS, steamNextRequestAt - Date.now());
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      const nextStart = Date.now() + STEAM_INTERVAL_MS;
      try {
        return await fetch(input, options);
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
      const price = Number(sub.price_in_cents_with_discount ?? sub.price_in_cents);
      const freeLicense = sub.is_free_license === true || sub.is_free_license === 1 || sub.is_free_license === "1";
      if (/^\d+$/.test(packageId) && Number(packageId) > 0 && freeLicense && price === 0) {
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

  async function fetchAppDetails(appId, country) {
    const url = new URL(`${STORE}/api/appdetails/`);
    url.searchParams.set("appids", String(appId));
    if (country) url.searchParams.set("cc", country);
    url.searchParams.set("l", "english");
    const response = await steamFetch(url, { credentials: country ? "omit" : "include", cache: "no-store" });
    if (!response.ok) throw new Error(`Steam Store details failed for ${appId} (${response.status}).`);
    const payload = await response.json();
    const result = payload?.[String(appId)];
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
    if (!forceRefresh && cached?.country === country && cacheAge >= 0 &&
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
    try {
      metadata = await getAppMetadata(candidate.appId, context.country, forceRefresh);
    } catch (error) {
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
    else if (metadata.comingSoon) message = "Not yet available on Steam.";
    else if (!isGame) message = `Store type is ${metadata.type}; only games are auto-claimed.`;
    else if (singleFreePackage) message = `Free license verified: ${metadata.eligiblePackages[0].label}.`;
    else if (metadata.eligiblePackages.length > 1) message = "Multiple zero-cost licenses found; skipped to avoid choosing the wrong package.";
    else if (metadata.isFree) message = "Free to Play, but Steam has no verified zero-cost license package for automatic claiming.";
    else message = "No verified zero-cost free-license package is available.";
    const result = {
      ...candidate,
      title: metadata.title || candidate.title || `Steam app ${candidate.appId}`,
      type: metadata.type,
      isFree: metadata.isFree,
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

  async function runAutoWorkflow(targetId = "", onlyAppIds = null, scan = null) {
    targetId = String(targetId || "");
    if (targetId && !/^\d{8,24}$/.test(targetId)) return { ok: false, message: "Invalid X history boundary." };
    if (workflowRunning) return { ok: false, message: "The Steam check is already running." };
    const { workflowState = {} } = await browser.storage.local.get("workflowState");
    if (workflowRunning) return { ok: false, message: "The Steam check is already running." };
    if (workflowState.phase === "processing" && workflowState.targetId === targetId && Date.now() - workflowState.startedAt < 10 * 60 * 1000) {
      return { ok: false, message: "The Steam check is already running." };
    }
    workflowRunning = true;
    const startedAt = Date.now();
    const stats = scan?.stats || {
      checked: 0, errors: 0, cached: 0, alreadyOwned: 0, skipped: 0,
      eligible: 0, suppressed: 0, attempted: 0, accepted: 0, failed: 0,
      verified: 0, pending: 0, queued: 0
    };
    if (scan) scan.stats = stats;
    stats.stage = "Steam sign-in";
    stats.queued = scan?.seen.size ?? onlyAppIds?.length ?? 0;
    const setWorkflow = async (state) => {
      if (scan) stats.queued = scan.seen.size;
      await browser.storage.local.set({ workflowState: {
        ...state, stats: { ...stats }, targetId, startedAt, updatedAt: Date.now()
      } });
    };

    try {
      await setWorkflow({ phase: "processing", message: "Checking Steam sign-in…" });
      const session = await readSteamSession();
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
      if (!scan) stats.queued = candidatesToProcess.length;
      await browser.storage.local.set({ candidates: allCandidates });
      let checked = 0;
      let claimed = 0;
      const claimHistory = store[CLAIM_HISTORY_KEY] || {};
      const acceptedIds = new Set();

      for (const candidate of candidatesToProcess) {
        stats.stage = "Check app";
        stats.appId = candidate.appId;
        await setWorkflow({ phase: "processing", message: `Checking app ${candidate.appId}…` });
        let checkedCandidate;
        try {
          checkedCandidate = await inspectCandidate(candidate, { ...session, library });
        } catch (error) {
          checkedCandidate = { ...candidate, owned: null, claimable: false, eligiblePackages: [], message: error.message, libraryCheckedAt: new Date().toISOString() };
        }
        byAppId.set(String(candidate.appId), checkedCandidate);
        checked += 1;
        stats.checked++;
        if (checkedCandidate.owned == null) stats.errors++;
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
          if (oldAttempt && Date.now() - Number(oldAttempt.at || 0) < CLAIM_RETRY_TTL_MS) {
            stats.suppressed++;
            if (oldAttempt.accepted) {
              stats.pending++;
              acceptedIds.add(String(candidate.appId));
            }
            checkedCandidate.claimable = false;
            checkedCandidate.message = oldAttempt.state === "pending"
              ? "A recent claim request has no recorded result; skipping a repeat request for 24 hours."
              : oldAttempt.accepted
                ? "A free-license request was already accepted recently; waiting for library verification."
                : "A recent claim attempt failed; skipping a repeat request for 24 hours.";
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
              } else stats.failed++;
            } catch (error) {
              stats.failed++;
              claimHistory[attemptKey][claimHistory[attemptKey].length - 1] = {
                at: attemptAt,
                state: "failed",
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
          return { ...candidate, owned: isOwned, claimable: false, message: "Steam accepted the free-license request; ownership is not visible yet. No repeat request for 24 hours." };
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
      await setWorkflow({ phase: "error", message: error.message, checked: stats.checked, claimed: stats.accepted });
      return { ok: false, message: error.message, reported: true };
    } finally {
      workflowRunning = false;
    }
  }

  globalThis.SteamGamesSteam = {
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
