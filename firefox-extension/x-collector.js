(() => {
  if (globalThis.__steamGamesPcCollectorInstalled) return;
  globalThis.__steamGamesPcCollectorInstalled = true;

  let running = false;
  let stoppedByUser = false;
  let currentScrolls = 0;
  const ACCOUNT = "SteamGamesPC";
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function accountPath(path) {
    return path.toLowerCase().replace(/\/+$/, "") === `/${ACCOUNT.toLowerCase()}`;
  }

  function isCard(node) {
    return node.tagName === "ARTICLE" || node.getAttribute("role") === "article" ||
      node.getAttribute("data-testid") === "tweet";
  }

  function isOwnTweetNode(node, article, body = false) {
    for (let parent = node.parentElement; parent && parent !== article; parent = parent.parentElement) {
      if (isCard(parent) || parent.getAttribute("data-testid") === "quoteTweet") return false;
      if (parent.tagName === "DIV" && parent.getAttribute("role") === "link") {
        // A clickable body can wrap the text. Quoted cards carry their own metadata.
        if (!body || !parent.querySelector('[data-testid="tweetText"]') ||
            parent.querySelector('[data-testid="User-Name"]') || parent.querySelector("time") ||
            parent.querySelector('a[href*="/status/"]')) return false;
      }
    }
    return true;
  }

  function ownTimeLink(article) {
    const time = Array.from(article.querySelectorAll("time")).find((node) => isOwnTweetNode(node, article));
    return time?.closest("a[href]") || null;
  }

  function ownTweetLinks(article) {
    return Array.from(article.querySelectorAll("a[href]")).filter((link) => isOwnTweetNode(link, article));
  }

  function accountStatusId(link) {
    try {
      const url = new URL(link.href, location.href);
      if (url.origin !== "https://x.com") return "";
      const match = url.pathname.match(new RegExp(`^/${ACCOUNT}/status/(\\d+)(?:/|$)`, "i"));
      return match?.[1] || "";
    } catch {
      return "";
    }
  }

  function originalId(article, links) {
    const context = Array.from(article.querySelectorAll('[data-testid="socialContext"]'))
      .find(node => isOwnTweetNode(node, article));
    if (/repost|retweeted/i.test(context?.innerText || "")) return "";

    const author = Array.from(article.querySelectorAll('[data-testid="User-Name"]'))
      .find(node => isOwnTweetNode(node, article));
    const profile = author?.querySelector("a[href]");
    if (profile) {
      const url = new URL(profile.href, location.href);
      if (url.origin !== "https://x.com" || !accountPath(url.pathname)) return "";
    } else if (author && !/@SteamGamesPC(?![a-z0-9_])/i.test(author.innerText || "")) return "";

    const timestamp = ownTimeLink(article);
    if (timestamp) {
      const direct = accountStatusId(timestamp);
      if (direct) return direct;
      const url = new URL(timestamp.href, location.href);
      return author && url.origin === "https://x.com"
        ? url.pathname.match(/^\/i\/(?:web\/)?status\/(\d+)\/?$/)?.[1] || "" : "";
    }
    const ids = new Set(links.filter(link => !link.closest('[data-testid="tweetText"]'))
      .map(accountStatusId).filter(Boolean));
    return ids.size === 1 ? [...ids][0] : "";
  }

  function readBody(article) {
    for (const selector of ['[data-testid="tweetText"]', "[lang]", 'div[dir="auto"]']) {
      const parts = [];
      for (const node of article.querySelectorAll(selector)) {
        if (!isOwnTweetNode(node, article, true) || node.closest('[data-testid="User-Name"]') ||
            node.closest('[role="group"]') || node.querySelector("time") ||
            node.querySelector('[data-testid="User-Name"]') || node.querySelector("article") ||
            node.querySelector('[data-testid="quoteTweet"]') || node.querySelector('div[role="link"]')) continue;
        const part = node.innerText?.trim() || node.textContent?.trim();
        if (part && !parts.some(previous => previous.includes(part))) parts.push(part);
      }
      if (parts.length) return parts.join("\n");
    }
    return "";
  }

  function recordFromArticle(article, id) {
    const text = readBody(article);
    const urls = new Set();
    function collect(value) {
      const pattern = /(?:^|[\s(])(?:https?:\/\/)?(?:store\.steampowered\.com|steamcommunity\.com)\/(?:app|games)\/(\d+)(?=\/|[?#\s]|$)/gi;
      for (const match of String(value || "").replace(/[\u200b-\u200f\u2060\ufeff]/g, "").matchAll(pattern)) {
        urls.add(`https://store.steampowered.com/app/${match[1]}/`);
      }
    }
    collect(text);
    for (const link of article.querySelectorAll("a[href]")) {
      if (!isOwnTweetNode(link, article, true)) continue;
      for (const attr of ["data-expanded-url", "title", "aria-label"]) collect(link.getAttribute(attr));
      collect(link.innerText);
      collect(link.textContent);
      collect(link.href);
    }
    const time = ownTimeLink(article)?.querySelector("time") || Array.from(article.querySelectorAll("time"))
      .find((node) => isOwnTweetNode(node, article));
    return {
      id,
      handle: "@SteamGamesPC",
      url: `https://x.com/${ACCOUNT}/status/${id}`,
      text,
      createdAt: time?.getAttribute("datetime") || "",
      steamLinks: [...urls]
    };
  }

  function compareIds(left, right) {
    try {
      const a = BigInt(left);
      const b = BigInt(right);
      return a < b ? -1 : a > b ? 1 : 0;
    } catch {
      return 0;
    }
  }

  async function writeState(patch) {
    const { collectorState = {} } = await browser.storage.local.get("collectorState");
    await browser.storage.local.set({
      collectorState: {
        ...collectorState,
        ...patch,
        updatedAt: new Date().toISOString()
      }
    });
  }

  async function saveRecords(records) {
    if (!records.length) return;
    const { posts = [] } = await browser.storage.local.get("posts");
    const byId = new Map(posts.map((post) => [String(post.id), post]));
    for (const record of records) {
      const old = byId.get(record.id);
      if (old && !record.text && !record.steamLinks.length) continue;
      if (old?.text && !record.text) record.text = old.text;
      if (old?.text === record.text && old.steamLinks?.length && !record.steamLinks.length) {
        record.steamLinks = old.steamLinks;
      }
      byId.set(record.id, record);
    }
    const merged = [...byId.values()].sort((a, b) => compareIds(b.id, a.id));
    await browser.storage.local.set({ posts: merged });
  }

  function visibleArticles() {
    const cards = new Set();
    for (const selector of ["article", '[role="article"]', '[data-testid="tweet"]']) {
      for (const node of document.querySelectorAll(selector)) cards.add(node);
    }
    const topLevel = [...cards].filter(node => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (cards.has(parent)) return false;
      }
      return true;
    });
    for (const cell of document.querySelectorAll('[data-testid="cellInnerDiv"]')) {
      if (!topLevel.some(card => cell.contains(card) || card.contains(cell))) topLevel.push(cell);
    }
    return topLevel;
  }

  const seenIds = new Set();
  const seenBodies = new Set();
  const recovered = new Map();
  const seenSteamLinks = new Set();

  const queued = new Set();
  let scanId;

  function queueSteam(posts) {
    const appIds = [];
    for (const post of posts) {
      if (post.handle !== "@SteamGamesPC" || post.url !== `https://x.com/SteamGamesPC/status/${post.id}`) continue;
      for (const link of post.steamLinks || []) {
        const id = link.match(/^https:\/\/store\.steampowered\.com\/app\/(\d{4,12})(?:\/|$)/)?.[1];
        if (!id || queued.has(id)) continue;
        queued.add(id);
        appIds.push(id);
      }
    }
    if (appIds.length) void browser.runtime.sendMessage({ type: "X_LINKS", scanId, appIds })
      .then(result => {
        if (!result?.ok && !result?.reported) throw new Error(result?.message || "No response from the Steam queue.");
      })
      .catch(error => browser.storage.local.set({ workflowState: { phase: "error", message: error.message } }));
  }

  function notifyWorkflow(tabId) {
    void browser.runtime.sendMessage({ type: "X_COLLECTION_DONE", targetId: "", tabId, scanId }).catch(() => {});
  }

  async function scan() {
    const records = [];
    const articles = visibleArticles();
    let statusLinkCards = 0;
    let canonicalStatusLinks = 0;
    let matchingAuthors = 0;
    let oldestSeenId = "";
    for (const article of articles) {
      const links = ownTweetLinks(article);
      if (links.some(link => String(link.href).includes("/status/"))) statusLinkCards += 1;
      canonicalStatusLinks += links.filter(link => accountStatusId(link)).length;
      const id = originalId(article, links);
      if (!id) continue;
      matchingAuthors += 1;
      const record = recordFromArticle(article, id);
      if (!oldestSeenId || compareIds(record.id, oldestSeenId) < 0) oldestSeenId = record.id;
      records.push(record);
    }
    const missing = records.filter(p => !seenIds.has(p.id) && !recovered.has(p.id) &&
      !p.steamLinks.length && (!p.text || /t\.co\/|steam/i.test(p.text))).map(p => p.id);
    while (missing.length && running) {
      const ids = missing.splice(0, 30);
      const result = await browser.runtime.sendMessage({ type: "X_RECOVER", ids });
      if (Array.isArray(result)) for (const post of result) recovered.set(post.id, post);
    }
    for (const record of records) {
      const saved = recovered.get(record.id);
      if (saved && !record.steamLinks.length) Object.assign(record, saved);
      seenIds.add(record.id);
      if (record.text) seenBodies.add(record.id);
      for (const link of record.steamLinks) seenSteamLinks.add(link);
    }
    await saveRecords(records);
    queueSteam(records);
    return {
      oldestSeenId,
      visibleCards: articles.length,
      statusLinkCards,
      canonicalStatusLinks,
      matchingAuthors,
      visibleAccountPosts: seenIds.size,
      visibleSteamLinks: seenSteamLinks.size
    };
  }

  async function run(tabId, resume) {
    if (location.hostname !== "x.com" || !accountPath(location.pathname)) {
      await writeState({ phase: "error", message: "Open the @SteamGamesPC profile timeline before starting." });
      return;
    }

    running = true;
    stoppedByUser = false;
    if (!resume) {
      currentScrolls = 0;
      seenIds.clear();
      seenBodies.clear();
      seenSteamLinks.clear();
    }
    recovered.clear();
    queued.clear();
    scanId = String(Date.now());
    const generation = scanId;
    await browser.storage.local.set({ steamPaused: false, steamRunId: scanId });
    const saved = await browser.storage.local.get("posts");
    queueSteam(saved.posts || []);
    for (const post of saved.posts || []) {
      if (post.fromEmbed) recovered.set(post.id, post);
    }
    let oldestSeenId = "";
    let unchangedOldestPages = 0;
    let unchangedScrollPages = 0;
    await writeState({
      phase: "running",
      message: resume ? "Resuming at the current timeline position." : "Reading original @SteamGamesPC posts from newest to older.",
      scope: "all-history",
      targetId: "",
      scrolls: currentScrolls,
      queuedGames: queued.size,
      tabId,
      startedAt: new Date().toISOString()
    });
    const scroller = document.scrollingElement || document.documentElement;
    if (!resume) {
      if (scroller) scroller.scrollTop = 0;
      if (typeof window.scrollTo === "function") window.scrollTo(0, 0);
    }
    await sleep(500);

    for (let scrolls = currentScrolls; running && generation === scanId; scrolls += 1) {
      currentScrolls = scrolls + 1;
      const result = await scan();
      if (generation !== scanId) return;
      if (!running) break;
      if (result.oldestSeenId) {
        if (oldestSeenId === result.oldestSeenId) unchangedOldestPages += 1;
        else unchangedOldestPages = 0;
        oldestSeenId = result.oldestSeenId;
      }
      const { posts = [] } = await browser.storage.local.get("posts");
      const savedCount = posts.length;
      await writeState({
        phase: "running",
        message: "Scrolling from newest to older @SteamGamesPC originals.",
        scope: "all-history",
        targetId: "",
        scrolls: scrolls + 1,
        oldestSeenId,
        visibleCards: result.visibleCards,
        bodiesRead: seenBodies.size,
        queuedGames: queued.size,
        statusLinkCards: result.statusLinkCards,
        canonicalStatusLinks: result.canonicalStatusLinks,
        matchingAuthors: result.matchingAuthors,
        visibleAccountPosts: result.visibleAccountPosts,
        visibleSteamLinks: result.visibleSteamLinks,
        count: savedCount,
        tabId
      });

      if (result.visibleAccountPosts > 0 && unchangedOldestPages >= 8) {
        running = false;
        await writeState({ phase: "done", message: "No older posts loaded. Any queued Steam checks will finish in the background.", scope: "all-history", targetId: "", scrolls: scrolls + 1, oldestSeenId, visibleAccountPosts: result.visibleAccountPosts, visibleSteamLinks: result.visibleSteamLinks, count: savedCount, tabId });
        notifyWorkflow(tabId);
        return;
      }
      const oldTop = scroller.scrollTop;
      window.scrollBy(0, Math.max(500, Math.floor(window.innerHeight * 0.82)));
      await sleep(1500);
      if (generation !== scanId) return;
      if (!running) break;
      if (scroller.scrollTop === oldTop) {
        scroller.scrollTop = scroller.scrollHeight;
        await sleep(700);
      }
      if (seenIds.size === 0 && scroller.scrollTop === oldTop) unchangedScrollPages += 1;
      else unchangedScrollPages = 0;
      if (seenIds.size === 0 && unchangedScrollPages >= 8) {
        running = false;
        await writeState({ phase: "error", message: `No original account posts were recognized after ${scrolls + 1} scrolls (${result.visibleCards} cards, ${result.statusLinkCards} status-link cards, ${result.canonicalStatusLinks} canonical @SteamGamesPC status links, ${result.matchingAuthors} matching original authors, ${result.visibleSteamLinks} Steam links); the page stopped moving. Check the active profile and retry.`, scope: "all-history", targetId: "", scrolls: scrolls + 1, oldestSeenId, visibleCards: result.visibleCards, statusLinkCards: result.statusLinkCards, canonicalStatusLinks: result.canonicalStatusLinks, matchingAuthors: result.matchingAuthors, visibleAccountPosts: result.visibleAccountPosts, visibleSteamLinks: result.visibleSteamLinks, count: savedCount, tabId });
        return;
      }
    }

    if (generation !== scanId) return;
    running = false;
    const { posts = [] } = await browser.storage.local.get("posts");
    const savedCount = posts.length;
    if (stoppedByUser) {
      await writeState({ phase: "stopped", message: "Scrolling stopped. Collected posts are saved locally.", scope: "all-history", targetId: "", scrolls: currentScrolls, oldestSeenId, visibleAccountPosts: seenIds.size, visibleSteamLinks: seenSteamLinks.size, count: savedCount, tabId });
      if (seenIds.size > 0) notifyWorkflow(tabId);
      return;
    }
    await writeState({
      phase: seenIds.size > 0 ? "done" : "error",
      message: seenIds.size > 0 ? "Collection stopped. Queued Steam checks continue." : `Collection stopped with no recognized posts (${seenSteamLinks.size} Steam links).`,
      scope: "all-history",
      targetId: "",
      scrolls: currentScrolls,
      oldestSeenId,
      visibleAccountPosts: seenIds.size,
      visibleSteamLinks: seenSteamLinks.size,
      count: savedCount,
      tabId
    });
    if (seenIds.size > 0) notifyWorkflow(tabId);
  }

  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === "X_START") {
      if (running) return Promise.resolve({ ok: false, message: "Collection is already running." });
      void run(Number(message.tabId || 0), stoppedByUser).catch(error => {
        running = false;
        return writeState({ phase: "error", message: `Scan failed: ${error.message}` });
      });
      return Promise.resolve({ ok: true });
    }
    if (message?.type === "X_STOP") {
      if (!running) return Promise.resolve({ ok: true });
      stoppedByUser = true;
      running = false;
      void writeState({ phase: "stopped", message: "Scrolling stopped. Collected posts are saved locally." });
      return Promise.resolve({ ok: true });
    }
    return undefined;
  });
})();
