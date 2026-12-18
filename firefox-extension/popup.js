"use strict";

const X_ORIGIN = "https://x.com/*";
const STEAM_ORIGIN = "https://store.steampowered.com/*";
const STORE = "https://store.steampowered.com";
const TARGET_STATUS_ID = "2131255657508831270";
const TARGET_POST_URL = `https://x.com/SteamGamesPC/status/${TARGET_STATUS_ID}`;
const SEED_CANDIDATES = [
  { appId: "3026390", title: "Bomb And Conquer", sourceStatusId: TARGET_STATUS_ID, sourceUrl: TARGET_POST_URL },
  { appId: "4606530", title: "Pushlings", sourceStatusId: TARGET_STATUS_ID, sourceUrl: TARGET_POST_URL },
  { appId: "5579870", title: "Satu GANG!", sourceStatusId: TARGET_STATUS_ID, sourceUrl: TARGET_POST_URL },
  { appId: "4250170", title: "FAT HOBO: Hobocop Saves Christmas", sourceStatusId: TARGET_STATUS_ID, sourceUrl: TARGET_POST_URL }
];

const $ = (id) => document.getElementById(id);
$('extension-version').textContent = `v${browser.runtime.getManifest().version}`;
const xStatus = $("x-status");
const steamStatus = $("steam-status");
let searchMatches = [];
let selectedSource = null;
let postsVisibleLimit = 20;

function setText(element, value) {
  element.textContent = String(value || "");
}

async function readStore(keys) {
  return browser.storage.local.get(keys);
}

async function writeStore(values) {
  await browser.storage.local.set(values);
}

async function ensureSeeds() {
  const state = await readStore(["seeded", "candidates"]);
  if (state.seeded) return state.candidates || [];
  const candidates = SEED_CANDIDATES.map((item) => ({
    ...item,
    owned: null,
    claimable: false,
    eligiblePackages: [],
    message: "Needs a Steam ownership and free-license check."
  }));
  await writeStore({ seeded: true, candidates });
  return candidates;
}

function appendIdFromString(value, ids) {
  const input = String(value || "");
  const numeric = input.match(/^\s*(\d{4,12})\s*$/);
  if (numeric) ids.add(numeric[1]);
  const urls = input.match(/https?:\/\/[^\s<>"']+/gi) || [];
  for (const url of urls) {
    const match = url.match(/store\.steampowered\.com\/app\/(\d+)/i);
    if (match) ids.add(match[1]);
  }
}

function idsInPost(post) {
  const ids = new Set();
  for (const link of post.steamLinks || []) appendIdFromString(link, ids);
  appendIdFromString(post.text, ids);
  return [...ids];
}

function isSteamGamesPcSource(source) {
  if (!source?.id || !source?.url) return false;
  try {
    const url = new URL(source.url);
    const match = url.hostname === "x.com" && url.pathname.match(/^\/SteamGamesPC\/status\/(\d+)$/i);
    return Boolean(match && match[1] === String(source.id));
  } catch {
    return false;
  }
}

function setSelectedSource(source) {
  if (!isSteamGamesPcSource(source)) {
    selectedSource = null;
    setText($("source-selection"), "Select a collected @SteamGamesPC post before adding another game.");
  } else {
    selectedSource = { id: String(source.id), url: source.url, text: String(source.text || "") };
    setText($("source-selection"), `Source selected: @SteamGamesPC post ${source.id}`);
  }
  void renderSearchResults();
}

function makeNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function makeSafeLink(url, label) {
  const anchor = makeNode("a", "", label);
  anchor.href = url;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  return anchor;
}

async function permissionState(origin) {
  return browser.permissions.contains({ origins: [origin] });
}

async function requestHost(origin, description) {
  const request = browser.permissions.request({ origins: [origin] });
  const granted = await request;
  if (!granted) throw new Error(`${description} permission was not granted.`);
  return true;
}

async function requestWorkflowHosts() {
  const request = browser.permissions.request({ origins: [X_ORIGIN, STEAM_ORIGIN, "https://cdn.syndication.twimg.com/*"] });
  if (!await request) throw new Error("Both X and Steam Store access are needed for the automatic workflow.");
}

async function readSteamSession() {
  return SteamGamesSteam.readSteamSession();
}

async function readOwnedLibrary() {
  return SteamGamesSteam.readOwnedLibrary();
}

async function inspectApp(candidate, context) {
  const entry = typeof candidate === "object"
    ? candidate
    : { appId: String(candidate), title: `Steam app ${candidate}` };
  return SteamGamesSteam.inspectCandidate(entry, context);
}

async function steamContext() {
  const session = await readSteamSession();
  const library = await readOwnedLibrary();
  return { ...session, library };
}

async function saveCandidate(candidate) {
  const { candidates = [] } = await readStore("candidates");
  const index = candidates.findIndex((item) => String(item.appId) === String(candidate.appId));
  if (index >= 0) candidates[index] = { ...candidates[index], ...candidate };
  else candidates.unshift(candidate);
  await writeStore({ candidates });
}

function candidateSource(candidate) {
  if (!candidate.sourceUrl) return "Added manually";
  return `From X post ${candidate.sourceStatusId || ""}`.trim();
}

async function renderAccess() {
  const xAllowed = await permissionState(X_ORIGIN);
  const steamAllowed = await permissionState(STEAM_ORIGIN);
  $("x-access").textContent = xAllowed ? "X access on" : "X access off";
  $("x-access").classList.toggle("on", xAllowed);
  $("steam-access").textContent = steamAllowed ? "Steam access on" : "Steam access off";
  $("steam-access").classList.toggle("on", steamAllowed);
}

function linkedReport({ posts = [], candidates = [], steamCheckHistory = {}, steamClaimHistory = {} }) {
  const sources = new Map();
  const postsById = new Map(posts.filter(isSteamGamesPcSource).map(p => [p.id, p]));
  let links = 0;
  let withSteam = 0;
  for (const post of postsById.values()) {
    const ids = idsInPost(post);
    if (ids.length) withSteam++;
    links += ids.length;
    for (const id of ids) if (!sources.has(id)) sources.set(id, post.url);
  }
  const byId = new Map(candidates.map(c => [String(c.appId), c]));
  const accepted = new Set(), unresolved = new Set();
  let lastCheck = 0, lastError = null, outdated = 0, skipped = 0, completed = 0;
  const rememberError = (id, message, at) => {
    if (message && (!lastError || at > lastError.at)) lastError = { appId: id, message, at };
  };
  for (const [key, attempts] of Object.entries(steamClaimHistory)) {
    const id = key.split(":")[0];
    if (!sources.has(id)) continue;
    const entries = [].concat(attempts);
    if (entries.some(a => a?.accepted === true)) accepted.add(id);
    if (entries.at(-1)?.state === "pending") unresolved.add(id);
    for (const a of entries) if (a.state === "failed") rememberError(id, a.message, Number(a.at));
  }
  let checked = 0, added = 0, owned = 0, pending = 0, errors = 0, unavailable = 0;
  const games = [];
  for (const [id, source] of sources) {
    const candidate = byId.get(id);
    const last = steamCheckHistory[id]?.at(-1);
    const attempted = Boolean(last || candidate?.libraryCheckedAt);
    const current = candidate?.libraryCheckedAt && (!last?.checkedAt || candidate.libraryCheckedAt >= last.checkedAt)
      ? candidate : last;
    const at = Math.max(Date.parse(last?.checkedAt) || 0, Date.parse(candidate?.libraryCheckedAt) || 0);
    lastCheck = Math.max(lastCheck, at);
    if (last && last.owned == null) rememberError(id, last.message, Date.parse(last.checkedAt) || 0);
    let result = "Unchecked";
    if (attempted) {
      checked++;
      if (current?.owned === true && accepted.has(id)) { added++; result = "Added"; }
      else if (current?.owned === true) { owned++; result = "Already owned"; }
      else if (accepted.has(id) || unresolved.has(id)) { pending++; result = "Awaiting verification"; }
      else if (last ? last.owned == null : current?.owned == null) { errors++; result = "Check failed"; }
      else if (SteamGamesSteam.needsRecheck(last)) { outdated++; result = "Recheck queued"; }
      else if (last?.unavailable) { unavailable++; result = "Store unavailable"; }
      else if (last && !last.claimable) { skipped++; result = "Ineligible"; }
      else result = "Not owned";
      if (current?.owned || accepted.has(id) || unresolved.has(id) ||
          (last?.owned === false && !last.claimable && !SteamGamesSteam.needsRecheck(last))) completed++;
    }
    games.push({ id, source, at, title: candidate?.title || last?.title || `App ${id}`, result });
  }
  return { games, completed, lastCheck, lastError, rows: {
    "Checks remaining": sources.size - completed,
    "Prior skips awaiting recheck": outdated,
    "Skipped as ineligible": skipped,
    "Unavailable Store listings": unavailable,
    "X post links": postsById.size,
    "Posts with Steam links": withSteam,
    "Steam game links across posts": links,
    "Unique Steam games": sources.size,
    "Steam games checked": `${checked} / ${sources.size}`,
    "Checks failed": errors,
    "Games already owned": checked > errors ? owned : "—",
    "Games added and verified": added,
    "Awaiting Steam verification": pending
  } };
}

function runRows({ collectorState: x = {}, workflowState: steam = {} }) {
  const s = steam.stats || {};
  const queued = Math.max(x.queuedGames || 0, s.queued || 0);
  const checked = s.checked || 0;
  const stage = s.stage || steam.phase || "Waiting";
  const status = name => s.stage === name ? (steam.phase === "error" ? "Failed" : "Checking") : "Waiting";
  return {
    "X collection": x.phase || "Idle",
    "Scrolls": x.scrolls || 0,
    "Post bodies read / posts seen": `${x.bodiesRead || 0} / ${x.visibleAccountPosts || 0}`,
    "Unique games seen while scrolling": x.visibleSteamLinks || 0,
    "Steam stage": steam.phase === "error" ? `Failed · ${stage}` : steam.phase === "paused" ? "Paused" : stage,
    ...(steam.phase === "error" ? { "Failure reason": steam.message } : {}),
    "Steam sign-in": s.stage === "Steam sign-in" ? status(s.stage) : s.region ? "Signed in" : "Waiting",
    "Store region": s.region || "—",
    "Library apps / packages": s.stage === "Load library" || s.libraryApps == null
      ? status("Load library") : `${s.libraryApps} / ${s.libraryPackages}`,
    "Current app ID": s.appId || "—",
    "Checks completed / queued": `${checked} / ${queued}`,
    "Checks remaining": Math.max(0, queued - checked),
    "Store cache hits": s.cached || 0,
    "Prior skips rechecked": s.rechecked || 0,
    "Store pages inspected": s.pages || 0,
    "Free Store actions found": s.pageOffers || 0,
    "Check errors": s.errors || 0,
    "Already owned": checked > (s.errors || 0) ? s.alreadyOwned : "—",
    "Skipped as ineligible": s.skipped || 0,
    "Eligible free licenses": s.eligible || 0,
    "Repeat claims skipped": s.suppressed || 0,
    "Claims attempted": s.attempted || 0,
    "Claims accepted / failed": `${s.accepted || 0} / ${s.failed || 0}`,
    "Awaiting library verification": s.pending || 0,
    "Added and verified": s.verified || 0
  };
}

function age(at) {
  if (!at) return "Never";
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (seconds < 60) return seconds + "s ago";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m ago";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "h ago";
  return Math.floor(seconds / 86400) + "d ago";
}

let savedReport;
let gameLimit = 36;
let gamePage = 0;
let requestingResume = false;
let activityState = {};
let workerBusy = false;
let refreshId = 0;

function renderActivity() {
  const { workflowState: w = {}, steamActivity: a, steamRetryAt = 0, collectorState: x = {} } = activityState;
  const s = w.stats || {};
  const now = Date.now();
  const cooldown = Math.max(0, Math.ceil((steamRetryAt - now) / 1000));
  const scanning = x.phase === "running";
  const busy = requestingResume || workerBusy;
  const resume = $("resume-steam");
  resume.disabled = busy || scanning || cooldown > 0;
  resume.textContent = cooldown ? "Cooldown · " + cooldown + "s" : busy ? "Steam queue running" :
    scanning ? "Scan in progress" : "Resume saved Steam queue";
  $("start-x").disabled = busy || scanning;
  $("stop-x").disabled = !busy && !scanning;
  $("check-library").disabled = busy;
  const stale = !busy && w.phase === "processing";
  const seconds = Math.max(0, Math.ceil(((a?.until || 0) - now) / 1000));
  setText($("live-steam"), stale ? "Queue interrupted · Resume to continue" :
    w.phase === "paused" ? "Paused · Finishing any request already sent" :
    busy && s.stage === "Check app" ? "Checking ownership and free licenses" :
    busy && w.phase !== "processing" ? "Preparing Steam queue…" : w.message || "Ready to scan");
  setText($("request-state"), cooldown ? "Steam throttled requests. Resume when the timer ends." :
    busy && a ? a.operation + " · " + a.step + " · " + age(a.since) +
      (a.until ? " · " + (a.step === "Waiting for Steam" ? "timeout in " : "sending in ") + seconds + "s" : "") :
    busy ? "Last update " + age(w.updatedAt) : "");
  const names = savedReport?.names;
  const describe = id => names?.get(String(id)) || "App " + id;
  setText($("queue-next"), busy && s.appId ? "Now · " + describe(s.appId) +
    "  →  Next · " + (s.nextAppId ? describe(s.nextAppId) : "End of batch") : "");
  const failure = [s.lastError, savedReport?.lastError].filter(Boolean).sort((a,b) => b.at - a.at)[0];
  $("last-error").hidden = !failure;
  if (failure) setText($("last-error"), "Last error · " + age(failure.at) +
    (failure.appId ? " · App " + failure.appId : "") + " · " + failure.message);
  setText($("last-check"), "Last check · " + age(savedReport?.lastCheck));
  for (const cell of document.querySelectorAll("[data-checked]")) cell.textContent = age(Number(cell.dataset.checked));
}

function renderRows(id, rows) {
  $(id).replaceChildren(...Object.entries(rows).map(([label, count]) => {
    const row = makeNode("tr");
    row.append(makeNode("th", "", label), makeNode("td", "", count));
    return row;
  }));
}

async function renderRunStats() {
  const rows = runRows(await readStore(["collectorState", "workflowState"]));
  // Keep both legacy export sections, but display each outcome only once.
  for (const key of ["Unique games seen while scrolling", "Checks completed / queued", "Checks remaining",
    "Already owned", "Skipped as ineligible", "Awaiting library verification", "Added and verified",
    "Current app ID", "Failure reason"]) delete rows[key];
  rows["Check errors this run"] = rows["Check errors"];
  delete rows["Check errors"];
  renderRows("run-stats", rows);
}

async function renderLinkedReport() {
  const report = linkedReport(await readStore(["posts", "candidates", "steamCheckHistory", "steamClaimHistory"]));
  savedReport = report;
  report.names = new Map(report.games.map(g => [g.id, g.title === "App " + g.id ? g.title : g.title + " (" + g.id + ")"]));
  const rows = { ...report.rows };
  delete rows["Steam games checked"];
  delete rows["Unique Steam games"];
  rows["Unresolved check errors"] = rows["Checks failed"];
  delete rows["Checks failed"];
  renderRows("totals", rows);
  $("progress").max = report.games.length || 1;
  $("progress").value = report.completed;
  setText($("progress-label"), report.completed + " / " + report.games.length + " games processed");
  renderActivity();
  $("linked-details").hidden = !report.games.length;
  renderGamePage();
}

function renderGamePage() {
  if (!$("linked-details").open || !savedReport) return;
  const query = $("game-filter").value.toLowerCase().trim();
  const games = savedReport.games.filter(g => !query || (g.title + " " + g.id + " " + g.result).toLowerCase().includes(query));
  const limit = 50;
  gamePage = Math.max(0, Math.min(gamePage, Math.ceil(games.length / limit) - 1));
  const start = gamePage * limit;
  $("previous-games").disabled = start === 0;
  $("next-games").disabled = start + limit >= games.length;
  setText($("game-range"), games.length ? (start + 1) + "–" + Math.min(start + limit, games.length) + " of " + games.length : "No matching games");
  $("linked-games").replaceChildren(...games.slice(start, start + limit).map(game => {
    const row = makeNode("tr");
    const title = makeNode("td");
    const source = makeNode("td");
    title.append(makeSafeLink(`${STORE}/app/${game.id}/`, game.title));
    source.append(makeSafeLink(game.source, "Post"));
    const time = makeNode("td", "", age(game.at));
    time.dataset.checked = String(game.at);
    if (game.at) time.title = new Date(game.at).toLocaleString();
    row.append(title, source, makeNode("td", "", game.result), time);
    return row;
  }));
}

async function renderPosts() {
  const { posts = [] } = await readStore("posts");
  const list = $("posts");
  list.replaceChildren();
  if (!posts.length) {
    $("more-posts").hidden = true;
    return;
  }
  const likely = posts.filter((post) => /\b(game|games|free|steam|claim|giveaway|play)\b/i.test(post.text || "") || idsInPost(post).length > 0);
  const appCount = new Set(posts.flatMap(idsInPost)).size;
  const summary = makeNode("p", "hint", `${appCount} unique Steam games across ${posts.length} saved posts. ${likely.length} posts match the game filter. Showing ${Math.min(likely.length, postsVisibleLimit)}.`);
  list.append(summary);
  for (const post of likely.slice(0, postsVisibleLimit)) {
    const card = makeNode("article", "post-card");
    const meta = makeNode("div", "post-meta");
    const date = post.createdAt ? new Date(post.createdAt).toLocaleString() : `Post ${post.id}`;
    meta.append(makeNode("span", "", date), makeSafeLink(post.url, "Open post"));
    card.append(meta, makeNode("p", "post-text", post.text || "(No text extracted)"));
    const appIds = idsInPost(post);
    {
      const actions = makeNode("div", "post-actions");
      const useSource = makeNode("button", "mini-button", "Use as source");
      useSource.type = "button";
      useSource.addEventListener("click", () => setSelectedSource(post));
      actions.append(useSource);
      if (appIds.length) {
        const add = makeNode("button", "mini-button", `Add linked app ID${appIds.length === 1 ? "" : "s"}: ${appIds.join(", ")}`);
        add.type = "button";
        add.addEventListener("click", async () => {
          for (const appId of appIds) {
            await saveCandidate({
              appId,
              title: `Steam app ${appId}`,
              sourceStatusId: String(post.id),
              sourceUrl: post.url,
              sourceText: post.text,
              owned: null,
              claimable: false,
              eligiblePackages: [],
              message: "Needs a Steam ownership and free-license check."
            });
          }
          await renderCandidates();
          setText(steamStatus, `Added ${appIds.length} app ID${appIds.length === 1 ? "" : "s"} from the X post.`);
        });
        actions.append(add);
      }
      card.append(actions);
    }
    list.append(card);
  }
  $("more-posts").hidden = likely.length <= postsVisibleLimit;
  $("more-posts").textContent = `Show ${Math.min(20, likely.length - postsVisibleLimit)} more posts`;
}

async function renderCandidates() {
  const {
    candidates = [],
    steamCheckHistory = {},
    steamClaimHistory = {}
  } = await readStore(["candidates", "steamCheckHistory", "steamClaimHistory"]);
  const list = $("candidates");
  const selectedIds = new Set([...list.querySelectorAll(".claim-checkbox:checked")].map(input => input.value));
  list.replaceChildren();
  let selectable = 0;
  $("more-games").hidden = candidates.length <= gameLimit;
  for (const candidate of candidates.slice(0, gameLimit)) {
    const appId = String(candidate.appId);
    const checks = Array.isArray(steamCheckHistory[appId]) ? steamCheckHistory[appId] : [];
    const claims = Object.entries(steamClaimHistory)
      .filter(([key]) => key.startsWith(`${appId}:`))
      .flatMap(([key, value]) => (Array.isArray(value) ? value : value ? [value] : []).map((attempt) => ({
        ...attempt,
        packageId: key.slice(appId.length + 1)
      })))
      .sort((left, right) => Number(right.at || 0) - Number(left.at || 0));
    const card = makeNode("article", "candidate-card");
    const title = makeNode("p", "candidate-title", candidate.title || `Steam app ${candidate.appId}`);
    const cacheNote = candidate.metadataCacheHit ? " · Store details from cache" : "";
    const historyCount = checks.length || claims.length ? ` · History: ${checks.length} checks, ${claims.length} claim attempts` : "";
    const details = makeNode("p", "candidate-detail", `App ${candidate.appId} · ${candidate.message || "Not checked"}${cacheNote}${historyCount}`);
    const meta = makeNode("div", "candidate-meta");
    meta.append(makeNode("span", "", candidateSource(candidate)));
    if (candidate.sourceUrl) meta.append(makeSafeLink(candidate.sourceUrl, "Source"));
    const actions = makeNode("div", "candidate-actions");
    if (candidate.claimable && !candidate.owned) {
      selectable += 1;
      const row = makeNode("label", "select-row");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "claim-checkbox";
      checkbox.value = String(candidate.appId);
      checkbox.checked = selectedIds.has(checkbox.value);
      checkbox.addEventListener("change", updateClaimButton);
      row.append(checkbox, makeNode("span", "", "Select free claim"));
      actions.append(row);
    } else {
      actions.append(makeNode("span", "select-row", candidate.owned ? "Owned" : "Not claimable"));
    }
    const open = makeNode("button", "mini-button", "Open Steam page");
    open.type = "button";
    open.addEventListener("click", () => browser.tabs.create({ url: `${STORE}/app/${candidate.appId}/` }));
    const remove = makeNode("button", "mini-button", "Remove");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      const state = await readStore("candidates");
      await writeStore({ candidates: (state.candidates || []).filter((item) => String(item.appId) !== String(candidate.appId)) });
      await renderCandidates();
    });
    actions.append(open, remove);
    card.append(title, details, meta, actions);
    if (checks.length || claims.length) {
      const history = document.createElement("details");
      history.className = "candidate-history";
      history.append(makeNode("summary", "", "View check and claim history"));
      const entries = makeNode("div", "candidate-history-list");
      for (const check of checks.slice(-5).reverse()) {
        const checkedAt = new Date(check.checkedAt).toLocaleString();
        entries.append(makeNode("p", "", `${checkedAt} · Check: ${check.message}${check.metadataCacheHit ? " · cached Store details" : ""}`));
      }
      for (const claim of claims.slice(0, 5)) {
        const claimedAt = new Date(Number(claim.at)).toLocaleString();
        entries.append(makeNode("p", "", `${claimedAt} · Claim ${claim.packageId}: ${claim.message || claim.state}`));
      }
      history.append(entries);
      card.append(history);
    }
    list.append(card);
  }
  $("claim-games").dataset.selectable = String(selectable);
  updateClaimButton();
}

function updateClaimButton() {
  const selected = document.querySelectorAll(".claim-checkbox:checked").length;
  $("claim-games").disabled = selected === 0;
  $("claim-games").textContent = selected ? `Add selected (${selected})` : "Add selected";
}

async function renderCollectorState() {
  const { collectorState = {} } = await readStore("collectorState");
  if (!collectorState.phase) {
    setText(xStatus, "Keep the @SteamGamesPC profile open in this window to scan.");
    return;
  }
  setText(xStatus, collectorState.message || collectorState.phase);
  if ((collectorState.phase === "error" || (collectorState.phase === "stopped" && !(collectorState.visibleAccountPosts > 0)))) {
    const { workflowState = {} } = await readStore("workflowState");
    if (workflowState.phase === "collecting" && workflowState.scope === collectorState.scope) {
      const stopped = collectorState.phase === "stopped";
      await writeStore({
        workflowState: {
          ...workflowState,
          phase: stopped ? "stopped" : "error",
          message: stopped ? "Steam check skipped because collection stopped before finding any posts." : `Steam check skipped: ${collectorState.message}`,
          updatedAt: Date.now()
        }
      });
    }
  }
}

async function renderWorkflowState() {
  const serial = ++refreshId;
  const [state, worker] = await Promise.all([
    readStore(["collectorState", "workflowState", "steamRetryAt", "steamActivity"]),
    browser.runtime.sendMessage({ type: "STEAM_STATUS" }).catch(() => null)
  ]);
  if (serial !== refreshId) return;
  activityState = state;
  workerBusy = worker?.busy ?? state.workflowState?.phase === "processing";
  renderActivity();
}

async function render() {
  await renderWorkflowState();
  await renderRunStats();
  await renderLinkedReport();
  await renderAccess();
  await renderPosts();
  await renderCandidates();
  await renderCollectorState();
}

async function openXProfile() {
  try {
    await requestHost(X_ORIGIN, "X");
    await browser.tabs.create({ url: "https://x.com/SteamGamesPC", active: true });
    setText(xStatus, "Opened @SteamGamesPC. Sign in if needed, then click Start scan and auto-add.");
    await renderAccess();
  } catch (error) {
    setText(xStatus, error.message);
  }
}

async function startXCollection() {
  try {
    await requestWorkflowHosts();
    const tabs = await browser.tabs.query({ currentWindow: true, url: X_ORIGIN });
    const tab = tabs.filter(t => /^https:\/\/x\.com\/SteamGamesPC\/?(?:[?#]|$)/i.test(t.url))
      .sort((a, b) => b.lastAccessed - a.lastAccessed)[0];
    if (!tab) throw new Error("Open the @SteamGamesPC profile in this window, then click Start.");
    const { posts = [] } = await readStore("posts");
    const local = await fetch(browser.runtime.getURL("recovered-posts.json"))
      .then(response => response.json()).catch(() => ({}));
    const repaired = posts.map(post => !post.text && !post.steamLinks?.length && local[post.id]
      ? { ...local[post.id], fromEmbed: true } : post);
    if (repaired.some((post, i) => post !== posts[i])) await writeStore({ posts: repaired });
    await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ["x-collector.js"] });
    const result = await browser.tabs.sendMessage(tab.id, { type: "X_START", tabId: tab.id });
    if (result?.ok === false) throw new Error(result.message);
    await renderCollectorState();
  } catch (error) {
    setText(xStatus, error.message);
  }
}

async function stopXCollection() {
  const { collectorState = {}, workflowState = {} } = await readStore(["collectorState", "workflowState"]);
  await writeStore({ steamPaused: true, workflowState: {
    ...workflowState, phase: "paused", message: "Paused. Any request already sent will finish. Resume when ready."
  } });
  if (!collectorState.tabId || collectorState.phase !== "running") return;
  try {
    await browser.tabs.sendMessage(collectorState.tabId, { type: "X_STOP" });
    setText(xStatus, "Stopping the feed collector…");
  } catch {
    await writeStore({ collectorState: { ...collectorState, phase: "stopped", message: "Collector tab is no longer available." } });
    await renderCollectorState();
  }
}

async function exportPosts() {
  const {
    posts = [],
    candidates = [],
    collectorState = {},
    workflowState = {},
    steamCheckHistory = {},
    steamClaimHistory = {}
  } = await readStore(["posts", "candidates", "collectorState", "workflowState", "steamCheckHistory", "steamClaimHistory"]);
  const exportedCandidates = candidates.map(({ appId, title, sourceStatusId, sourceUrl, message, owned, claimable }) => {
    const appKey = String(appId);
    const claimHistory = Object.entries(steamClaimHistory)
      .filter(([key]) => key.startsWith(`${appKey}:`))
      .flatMap(([key, value]) => (Array.isArray(value) ? value : value ? [value] : []).map((attempt) => ({
        ...attempt,
        packageId: key.slice(appKey.length + 1)
      })));
    return {
      appId, title, sourceStatusId, sourceUrl, message, owned, claimable,
      checkHistory: steamCheckHistory[appKey] || [],
      claimHistory
    };
  });
  const payload = {
    exportedAt: new Date().toISOString(),
    account: "@SteamGamesPC",
    scope: collectorState.scope || "all-history",
    collectorState,
    workflowState,
    currentRun: runRows({ collectorState, workflowState }),
    linkedGames: linkedReport({ posts, candidates, steamCheckHistory, steamClaimHistory }),
    posts,
    candidates: exportedCandidates
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = "steamgamespctweets-export.json";
  anchor.click();
  URL.revokeObjectURL(objectUrl);
}

async function clearPosts() {
  if (!window.confirm("Clear locally saved X posts? Candidate games will remain.")) return;
  postsVisibleLimit = 20;
  setSelectedSource(null);
  await writeStore({ posts: [] });
  await renderPosts();
  setText(xStatus, "Collected posts cleared from Firefox storage.");
}

async function clearAll() {
  if (!window.confirm("Clear collected posts, candidates, and scan results from Firefox storage?")) return;
  setSelectedSource(null);
  postsVisibleLimit = 20;
  await browser.storage.local.clear();
  await ensureSeeds();
  await render();
  setText(steamStatus, "Local extension data cleared. The four games from the supplied post were restored as candidates.");
}

function appIdFromInput(value) {
  const raw = String(value || "").trim();
  if (/^\d{4,12}$/.test(raw)) return raw;
  const match = raw.match(/store\.steampowered\.com\/app\/(\d+)/i);
  return match?.[1] || "";
}

async function addCandidate(appId, title, source) {
  if (!isSteamGamesPcSource(source)) throw new Error("Select a collected @SteamGamesPC post as the source before adding a candidate.");
  const { candidates = [] } = await readStore("candidates");
  const existing = candidates.find((item) => String(item.appId) === String(appId));
  await saveCandidate({
    ...(existing || {}),
    appId: String(appId),
    title: title || existing?.title || `Steam app ${appId}`,
    sourceStatusId: source?.id || existing?.sourceStatusId || "",
    sourceUrl: source?.url || existing?.sourceUrl || "",
    sourceText: source?.text || existing?.sourceText || "",
    owned: null,
    claimable: false,
    eligiblePackages: [],
    message: "Needs a Steam ownership and free-license check."
  });
}

async function renderSearchResults() {
  const root = $("search-results");
  root.replaceChildren();
  if (!searchMatches.length) {
    root.hidden = true;
    return;
  }
  root.hidden = false;
  for (const item of searchMatches.slice(0, 8)) {
    const card = makeNode("div", "search-card");
    const description = makeNode("p", "", `${item.name} · app ${item.id}`);
    const add = makeNode("button", "mini-button", "Add candidate");
    add.type = "button";
    add.disabled = !isSteamGamesPcSource(selectedSource);
    add.addEventListener("click", async () => {
      try {
        await addCandidate(String(item.id), item.name, selectedSource);
        await renderCandidates();
        setText(steamStatus, `Added ${item.name} from the selected X post. Check ownership before claiming.`);
      } catch (error) {
        setText(steamStatus, error.message);
      }
    });
    card.append(description, add);
    root.append(card);
  }
}

async function searchGame() {
  const query = $("game-query").value.trim();
  if (!query) {
    setText(steamStatus, "Enter an app ID, Steam URL, or game title.");
    return;
  }
  if (!isSteamGamesPcSource(selectedSource)) {
    setText(steamStatus, "Select a collected @SteamGamesPC post before adding a game.");
    return;
  }
  const directAppId = appIdFromInput(query);
  if (directAppId) {
    try {
      await addCandidate(directAppId, "", selectedSource);
    } catch (error) {
      setText(steamStatus, error.message);
      return;
    }
    $("game-query").value = "";
    searchMatches = [];
    await renderSearchResults();
    await renderCandidates();
    setText(steamStatus, `Added app ${directAppId}. Check ownership before claiming.`);
    return;
  }

  try {
    await requestHost(STEAM_ORIGIN, "Steam Store");
    const { country } = await readSteamSession();
    const url = new URL(`${STORE}/api/storesearch/`);
    url.searchParams.set("term", query);
    url.searchParams.set("l", "english");
    if (country) url.searchParams.set("cc", country);
    const response = await SteamGamesSteam.steamFetch(url, { credentials: country ? "omit" : "include", cache: "no-store" });
    if (!response.ok) throw new Error(`Steam search failed (${response.status}).`);
    const payload = await response.json();
    const items = Array.isArray(payload.items) ? payload.items : Array.isArray(payload.results) ? payload.results : [];
    searchMatches = items
      .filter((item) => item && item.id && item.name && (!item.type || item.type === "game"))
      .map((item) => ({ id: String(item.id), name: String(item.name) }))
      .slice(0, 8);
    await renderSearchResults();
    setText(steamStatus, searchMatches.length ? `Review Steam's matches for “${query}”.` : `No Steam game matches for “${query}”.`);
    await renderAccess();
  } catch (error) {
    setText(steamStatus, error.message);
  }
}

async function checkLibrary() {
  try {
    await requestHost(STEAM_ORIGIN, "Steam Store");
    const { candidates = [] } = await readStore("candidates");
    if (!candidates.length) throw new Error("Add at least one Steam app first.");
    setText(steamStatus, "Checking your signed-in account and candidate games…");
    const context = await steamContext();
    let checked = 0;
    for (const candidate of candidates) {
      try {
        const details = await inspectApp(candidate, context);
        await saveCandidate({ ...candidate, ...details, sourceStatusId: candidate.sourceStatusId || "", sourceUrl: candidate.sourceUrl || "", sourceText: candidate.sourceText || "" });
      } catch (error) {
        await saveCandidate({ ...candidate, owned: null, claimable: false, eligiblePackages: [], message: error.message });
      }
      checked += 1;
      setText(steamStatus, `Checked ${checked} of ${candidates.length} candidates.`);
      await renderCandidates();
    }
    const latest = (await readStore("candidates")).candidates || [];
    const owned = latest.filter((item) => item.owned).length;
    const claimable = latest.filter((item) => item.claimable && !item.owned).length;
    setText(steamStatus, `Checked ${latest.length} candidates: ${owned} already owned, ${claimable} verified free license${claimable === 1 ? "" : "s"} ready.`);
    await renderAccess();
  } catch (error) {
    setText(steamStatus, error.message);
  }
}

async function claimSelected() {
  const selected = [...document.querySelectorAll(".claim-checkbox:checked")].map((input) => input.value);
  if (!selected.length) return;
  try {
    await requestHost(STEAM_ORIGIN, "Steam Store");
    const result = await browser.runtime.sendMessage({ type: "STEAM_PROCESS_SELECTED", targetId: "", appIds: selected });
    await renderCandidates();
    setText(steamStatus, result.message || (result.ok ? "Selected games were processed." : "Steam processing failed."));
  } catch (error) {
    setText(steamStatus, error.message);
  }
}

function exportPostsHandler() {
  void exportPosts();
}

$("open-x").addEventListener("click", () => void openXProfile());
$("linked-details").addEventListener("toggle", renderGamePage);
$("game-filter").addEventListener("input", () => { gamePage = 0; renderGamePage(); });
$("previous-games").addEventListener("click", () => { gamePage--; renderGamePage(); });
$("next-games").addEventListener("click", () => { gamePage++; renderGamePage(); });
$("start-x").addEventListener("click", () => void startXCollection());
$("stop-x").addEventListener("click", () => void stopXCollection());
$("more-games").addEventListener("click", () => { gameLimit += 36; void renderCandidates(); });
$("resume-steam").addEventListener("click", async () => {
  if (requestingResume || $("resume-steam").disabled) return;
  requestingResume = true;
  renderActivity();
  let failure;
  try {
    await requestHost(STEAM_ORIGIN, "Steam Store");
    const result = await browser.runtime.sendMessage({ type: "STEAM_RESUME" });
    if (!result?.ok) failure = result?.message || "Could not resume Steam.";
  } catch (error) {
    failure = error.message;
  } finally {
    requestingResume = false;
    await renderWorkflowState();
    if (failure) setText($("live-steam"), failure);
  }
});
$("export-posts").addEventListener("click", exportPostsHandler);
$("clear-posts").addEventListener("click", () => void clearPosts());
$("more-posts").addEventListener("click", () => {
  postsVisibleLimit += 20;
  void renderPosts();
});
$("clear-all").addEventListener("click", () => void clearAll());
$("search-game").addEventListener("click", () => void searchGame());
$("game-query").addEventListener("keydown", (event) => {
  if (event.key === "Enter") void searchGame();
});
$("check-library").addEventListener("click", () => void checkLibrary());
$("claim-games").addEventListener("click", () => void claimSelected());

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.collectorState || changes.workflowState) void renderRunStats();
  if (changes.posts || changes.candidates || changes.steamCheckHistory || changes.steamClaimHistory) void renderLinkedReport();
  if (changes.posts) void renderPosts();
  if (changes.candidates || changes.steamClaimHistory) void renderCandidates();
  if (changes.collectorState) void renderCollectorState();
  if (changes.workflowState || changes.collectorState || changes.steamActivity || changes.steamRetryAt) void renderWorkflowState();
});

void (async () => {
  await ensureSeeds();
  await render();
  setInterval(renderActivity, 1000);
  setInterval(() => { if (workerBusy) void renderWorkflowState(); }, 3000);
})();
