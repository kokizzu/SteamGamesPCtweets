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
    const nearestArticle = node.closest("article");
    if (!nearestArticle) return true;
    if (nearestArticle === article) return true;
    if (article.tagName === "ARTICLE" || !article.contains(nearestArticle)) return false;

    let outermostArticle = nearestArticle;
    let parentArticle = nearestArticle.parentElement?.closest("article") || null;
    while (parentArticle && article.contains(parentArticle)) {
      outermostArticle = parentArticle;
      parentArticle = parentArticle.parentElement?.closest("article") || null;
    }
    return outermostArticle === nearestArticle;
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
      if (url.hostname.toLowerCase() !== "x.com") return "";
      const match = url.pathname.match(new RegExp(`^/${ACCOUNT}/status/(\\d+)(?:/|$)`, "i"));
      return match?.[1] || "";
    } catch {
      return "";
    }
  }

  function authoredByAccount(article) {
    const links = ownTweetLinks(article);
    const hasCanonicalStatusLink = links.some((link) => Boolean(accountStatusId(link)));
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
    if (!accountLink && !exactHandle && !ownStatusLink && !hasCanonicalStatusLink) return false;

    const socialContext = Array.from(article.querySelectorAll('[data-testid="socialContext"]'))
      .find((node) => isOwnTweetNode(node, article));
    if (socialContext && /repost|retweeted/i.test(socialContext.innerText || "")) return false;
    return true;
  }

  function statusIdFromArticle(article) {
    const canonicalStatus = ownTweetLinks(article).map(accountStatusId).find(Boolean);
    if (canonicalStatus) return canonicalStatus;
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

  function recordFromArticle(article, authorVerified = false) {
    if (!authorVerified && !authoredByAccount(article)) return null;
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

  async function saveRecords(records) {
    if (!records.length) return;
    const { posts = [] } = await browser.storage.local.get("posts");
    const byId = new Map(posts.map((post) => [String(post.id), post]));
    for (const record of records) byId.set(String(record.id), record);
    const merged = [...byId.values()].sort((a, b) => compareIds(b.id, a.id));
    await browser.storage.local.set({ posts: merged });
  }

  function visibleArticles() {
    const articles = Array.from(document.querySelectorAll("article"));
    if (articles.length) {
      const topLevel = articles.filter((article) => !article.parentElement?.closest("article"));
      if (topLevel.length) return topLevel;
    }
    const timelineCells = Array.from(document.querySelectorAll('[data-testid="cellInnerDiv"]'));
    if (timelineCells.length) return timelineCells;
    const cards = new Set();
    for (const node of document.querySelectorAll('[data-testid="tweet"]')) cards.add(node.closest("article") || node);
    return [...cards];
  }

  const seenIds = new Set();
  const seenSteamLinks = new Set();

  function notifyWorkflow(tabId) {
    void browser.runtime.sendMessage({ type: "X_COLLECTION_DONE", targetId: "", tabId }).catch(() => {});
  }

  async function scan() {
    const records = [];
    const articles = visibleArticles();
    let statusLinkCards = 0;
    let canonicalStatusLinks = 0;
    let matchingAuthors = 0;
    let oldestSeenId = "";
    for (const article of articles) {
      if (ownTweetLinks(article).some((link) => String(link.href || "").includes("/status/"))) statusLinkCards += 1;
      canonicalStatusLinks += ownTweetLinks(article).filter((link) => Boolean(accountStatusId(link))).length;
      const authorVerified = authoredByAccount(article);
      if (authorVerified) matchingAuthors += 1;
      const record = authorVerified ? recordFromArticle(article, true) : null;
      if (!record) continue;
      seenIds.add(record.id);
      for (const link of record.steamLinks) seenSteamLinks.add(link);
      if (!oldestSeenId || compareIds(record.id, oldestSeenId) < 0) oldestSeenId = record.id;
      records.push(record);
    }
    await saveRecords(records);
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

  async function run(tabId) {
    if (location.hostname !== "x.com" || !accountPath(location.pathname)) {
      await writeState({ phase: "error", message: "Open the @SteamGamesPC profile timeline before starting." });
      return;
    }

    running = true;
    stoppedByUser = false;
    currentScrolls = 0;
    seenIds.clear();
    seenSteamLinks.clear();
    let oldestSeenId = "";
    let unchangedOldestPages = 0;
    let unchangedScrollPages = 0;
    await writeState({
      phase: "running",
      message: "Reading original @SteamGamesPC posts from newest to older.",
      scope: "all-history",
      targetId: "",
      scrolls: 0,
      tabId,
      startedAt: new Date().toISOString()
    });
    const scroller = document.scrollingElement || document.documentElement;
    if (scroller) scroller.scrollTop = 0;
    if (typeof window.scrollTo === "function") window.scrollTo(0, 0);
    await sleep(500);

    for (let scrolls = 0; running; scrolls += 1) {
      currentScrolls = scrolls + 1;
      const result = await scan();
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
        await writeState({ phase: "done", message: "No older posts loaded after repeated scrolls; starting the Steam check.", scope: "all-history", targetId: "", scrolls: scrolls + 1, oldestSeenId, visibleAccountPosts: result.visibleAccountPosts, visibleSteamLinks: result.visibleSteamLinks, count: savedCount, tabId });
        notifyWorkflow(tabId);
        return;
      }
      const oldTop = scroller.scrollTop;
      window.scrollBy(0, Math.max(500, Math.floor(window.innerHeight * 0.82)));
      await sleep(1500);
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
      message: seenIds.size > 0 ? "Collection stopped; starting the Steam check." : `Collection stopped with no recognized posts (${seenSteamLinks.size} Steam links).`,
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
      void run(Number(message.tabId || 0));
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
