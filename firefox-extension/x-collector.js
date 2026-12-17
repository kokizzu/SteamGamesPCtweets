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

  function isOwnTweetNode(node, article) {
    const nearestTweet = node.closest('article[data-testid="tweet"]') || node.closest("article");
    return !nearestTweet || nearestTweet === article;
  }

  function ownTimeLink(article) {
    const time = Array.from(article.querySelectorAll("time")).find((node) => isOwnTweetNode(node, article));
    return time?.closest("a[href]") || null;
  }

  function ownTweetLinks(article) {
    return Array.from(article.querySelectorAll("a[href]")).filter((link) => isOwnTweetNode(link, article));
  }

  function authoredByAccount(article) {
    const userName = Array.from(article.querySelectorAll('[data-testid="User-Name"]'))
      .find((node) => isOwnTweetNode(node, article));
    const authorLinks = Array.from(userName?.querySelectorAll("a[href]") || []);
    const accountLink = authorLinks
      .some((link) => {
        try {
          const path = new URL(link.href, location.href).pathname.toLowerCase().replace(/\/+$/, "");
          return path === `/${ACCOUNT.toLowerCase()}`;
        } catch {
          return false;
        }
      });
    const exactHandle = userName && /@SteamGamesPC(?![a-z0-9_])/i.test(userName.innerText || "");
    let ownStatusLink = false;
    try {
      const path = new URL(ownTimeLink(article)?.href || "", location.href).pathname;
      ownStatusLink = new RegExp(`^/${ACCOUNT}/status/\\d+$`, "i").test(path);
    } catch {
      // The author selector and timestamp URL can both be absent on some X layouts.
    }
    if (!accountLink && !exactHandle && !ownStatusLink) return false;

    const socialContext = Array.from(article.querySelectorAll('[data-testid="socialContext"]'))
      .find((node) => isOwnTweetNode(node, article));
    if (socialContext && /repost|retweeted/i.test(socialContext.innerText || "")) return false;
    return true;
  }

  function statusIdFromArticle(article) {
    const timeLink = ownTimeLink(article);
    if (timeLink) {
      try {
        const timePath = new URL(timeLink.href, location.href).pathname;
        const timeMatch = timePath.match(/\/status\/(\d+)(?:\/|$)/i);
        if (timeMatch) return timeMatch[1];
      } catch {
        // Fall through to the post links.
      }
    }
    const links = [timeLink, ...ownTweetLinks(article).filter((link) => link.href.includes("/status/"))].filter(Boolean);
    for (const link of links) {
      try {
        const url = new URL(link.href, location.href);
        const match = url.pathname.match(/\/status\/(\d+)(?:\/|$)/i);
        if (match) return match[1];
      } catch {
        // Ignore malformed links from the page.
      }
    }
    return "";
  }

  function recordFromArticle(article) {
    if (!authoredByAccount(article)) return null;
    const id = statusIdFromArticle(article);
    if (!id) return null;

    const textNode = Array.from(article.querySelectorAll('[data-testid="tweetText"]'))
      .find((node) => isOwnTweetNode(node, article)) ||
      Array.from(article.querySelectorAll("[lang]")).find((node) => isOwnTweetNode(node, article));
    const text = (textNode?.innerText || "").trim();
    const urls = new Set();
    for (const link of ownTweetLinks(article)) {
      const values = [
        link.getAttribute("data-expanded-url"),
        link.getAttribute("title"),
        link.getAttribute("aria-label"),
        link.innerText,
        link.href
      ].filter(Boolean);
      for (const value of values) {
        const match = String(value).match(/(?:https?:\/\/)?(?:store\.steampowered\.com|steamcommunity\.com)\/(?:app|games)\/(\d+)(?:\/[^\s]*)?/i);
        if (match) urls.add(`https://store.steampowered.com/app/${match[1]}/`);
      }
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

  async function saveRecords(records, targetId) {
    if (!records.length) return;
    const { posts = [] } = await browser.storage.local.get("posts");
    const byId = new Map(posts.map((post) => [String(post.id), post]));
    for (const record of records) {
      if (compareIds(record.id, targetId) <= 0) byId.set(String(record.id), record);
    }
    const merged = [...byId.values()].sort((a, b) => compareIds(b.id, a.id));
    await browser.storage.local.set({ posts: merged });
  }

  function visibleArticles() {
    const tweetArticles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    if (tweetArticles.length) {
      return tweetArticles.filter((article) => !article.parentElement?.closest('article[data-testid="tweet"]'));
    }
    const cards = new Set();
    for (const node of document.querySelectorAll('[data-testid="tweet"]')) cards.add(node.closest("article") || node);
    return [...cards];
  }

  const seenIds = new Set();
  const seenSteamLinks = new Set();

  function notifyWorkflow(targetId, tabId) {
    void browser.runtime.sendMessage({ type: "X_COLLECTION_DONE", targetId, tabId }).catch(() => {});
  }

  async function scan(targetId) {
    const records = [];
    let targetFound = false;
    let oldestSeenId = "";
    let oldestInScopeId = "";
    for (const article of visibleArticles()) {
      const record = recordFromArticle(article);
      if (!record) continue;
      seenIds.add(record.id);
      for (const link of record.steamLinks) seenSteamLinks.add(link);
      if (record.id === targetId) targetFound = true;
      if (!oldestSeenId || compareIds(record.id, oldestSeenId) < 0) oldestSeenId = record.id;
      if (compareIds(record.id, targetId) <= 0) {
        records.push(record);
        if (!oldestInScopeId || compareIds(record.id, oldestInScopeId) < 0) oldestInScopeId = record.id;
      }
    }
    await saveRecords(records, targetId);
    return {
      targetFound,
      anchorReached: Boolean(oldestSeenId && compareIds(oldestSeenId, targetId) <= 0),
      oldestSeenId,
      oldestInScopeId,
      visibleAccountPosts: seenIds.size,
      visibleSteamLinks: seenSteamLinks.size
    };
  }

  async function run(targetId, tabId) {
    if (!/^\d{8,24}$/.test(targetId)) {
      await writeState({ phase: "error", message: "Enter a numeric X post ID." });
      return;
    }
    if (location.hostname !== "x.com" || !accountPath(location.pathname)) {
      await writeState({ phase: "error", message: "Open the @SteamGamesPC profile timeline before starting." });
      return;
    }

    running = true;
    stoppedByUser = false;
    currentScrolls = 0;
    let targetFound = false;
    let anchorReached = false;
    let oldestSeenId = "";
    let oldestInScopeId = "";
    let unchangedOldestPages = 0;
    const maxScrolls = 180;
    await writeState({
      phase: "running",
      message: "Reading original @SteamGamesPC posts and looking for the start ID.",
      targetId,
      targetFound: false,
      scrolls: 0,
      tabId,
      startedAt: new Date().toISOString()
    });

    for (let scrolls = 0; scrolls < maxScrolls && running; scrolls += 1) {
      currentScrolls = scrolls + 1;
      const result = await scan(targetId);
      targetFound ||= result.targetFound;
      anchorReached ||= result.anchorReached;
      if (result.oldestSeenId) {
        if (oldestSeenId === result.oldestSeenId) unchangedOldestPages += 1;
        else unchangedOldestPages = 0;
        oldestSeenId = result.oldestSeenId;
      }
      if (result.oldestInScopeId) oldestInScopeId = result.oldestInScopeId;
      const { posts = [] } = await browser.storage.local.get("posts");
      const inScopeCount = posts.filter((post) => compareIds(post.id, targetId) <= 0).length;
      await writeState({
        phase: "running",
        message: anchorReached ? "Start point reached; collecting this post and older originals." : "Scrolling the account timeline to the start point.",
        targetId,
        targetFound,
        anchorReached,
        scrolls: scrolls + 1,
        oldestSeenId,
        oldestInScopeId,
        visibleAccountPosts: result.visibleAccountPosts,
        visibleSteamLinks: result.visibleSteamLinks,
        count: inScopeCount,
        tabId
      });

      if (anchorReached && unchangedOldestPages >= 8) {
        running = false;
        await writeState({ phase: "done", message: "No older posts loaded after repeated scrolls.", targetFound, anchorReached, scrolls: scrolls + 1, oldestSeenId, oldestInScopeId, visibleAccountPosts: result.visibleAccountPosts, visibleSteamLinks: result.visibleSteamLinks, count: inScopeCount, tabId });
        notifyWorkflow(targetId, tabId);
        return;
      }
      if (!anchorReached && unchangedOldestPages >= 10) {
        running = false;
        await writeState({ phase: "error", message: `No account posts reached the start ID yet (${result.visibleAccountPosts} recognized posts, ${result.visibleSteamLinks} Steam links). Check the active profile and ID, then retry.`, targetFound: false, anchorReached: false, scrolls: scrolls + 1, oldestSeenId, oldestInScopeId, visibleAccountPosts: result.visibleAccountPosts, visibleSteamLinks: result.visibleSteamLinks, count: inScopeCount, tabId });
        return;
      }

      const scroller = document.scrollingElement || document.documentElement;
      const oldTop = scroller.scrollTop;
      window.scrollBy(0, Math.max(500, Math.floor(window.innerHeight * 0.82)));
      await sleep(1500);
      if (scroller.scrollTop === oldTop) {
        scroller.scrollTop = scroller.scrollHeight;
        await sleep(700);
      }
    }

    running = false;
    const { posts = [] } = await browser.storage.local.get("posts");
    const inScopeCount = posts.filter((post) => compareIds(post.id, targetId) <= 0).length;
    if (stoppedByUser) {
      await writeState({ phase: "stopped", message: "Scrolling stopped. Collected posts are saved locally.", targetFound, anchorReached, scrolls: currentScrolls, oldestSeenId, oldestInScopeId, visibleAccountPosts: seenIds.size, visibleSteamLinks: seenSteamLinks.size, count: inScopeCount, tabId });
      if (anchorReached) notifyWorkflow(targetId, tabId);
      return;
    }
    await writeState({
      phase: anchorReached ? "done" : "error",
      message: anchorReached ? "Scroll limit reached; collected posts are saved locally." : `Scroll limit reached before the start ID (${seenIds.size} recognized posts, ${seenSteamLinks.size} Steam links).`,
      targetFound,
      anchorReached,
      scrolls: maxScrolls,
      oldestSeenId,
      oldestInScopeId,
      visibleAccountPosts: seenIds.size,
      visibleSteamLinks: seenSteamLinks.size,
      count: inScopeCount,
      tabId
    });
    if (anchorReached) notifyWorkflow(targetId, tabId);
  }

  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === "X_START") {
      if (running) return Promise.resolve({ ok: false, message: "Collection is already running." });
      void run(String(message.targetId || ""), Number(message.tabId || 0));
      return Promise.resolve({ ok: true });
    }
    if (message?.type === "X_STOP") {
      stoppedByUser = true;
      running = false;
      void writeState({ phase: "stopped", message: "Scrolling stopped. Collected posts are saved locally." });
      return Promise.resolve({ ok: true });
    }
    return undefined;
  });
})();
