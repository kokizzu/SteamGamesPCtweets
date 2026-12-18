"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const START_ID = "2131354810356297736";
const OLDER_ID = "2131255657508831270";
const projectRoot = path.resolve(__dirname, "..");

class MockElement {
  constructor(tag, { testId = "", attrs = {}, href = "", text = "" } = {}) {
    this.tagName = tag.toUpperCase();
    this.testId = testId;
    this.attrs = { ...attrs };
    this.href = href || attrs.href || "";
    this.innerText = text;
    this.children = [];
    this.parentElement = null;
  }

  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      this.children.push(child);
    }
  }

  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentElement;
    }
    return false;
  }

  getAttribute(name) {
    if (name === "data-testid") return this.testId || null;
    if (name === "href") return this.href || null;
    return this.attrs[name] ?? null;
  }

  closest(selector) {
    let node = this;
    while (node) {
      if (selector === 'a[href]' && node.tagName === "A" && node.href) return node;
      if (selector === "article" && node.tagName === "ARTICLE") return node;
      if (selector === 'article[data-testid="tweet"]' && node.tagName === "ARTICLE" && node.testId === "tweet") return node;
      node = node.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const matches = (node) => {
      if (selector === "time") return node.tagName === "TIME";
      if (selector === "a[href]") return node.tagName === "A" && Boolean(node.href);
      if (selector === 'a[href*="/status/"]') return node.tagName === "A" && node.href.includes("/status/");
      if (selector === 'article[data-testid="tweet"]') return node.tagName === "ARTICLE" && node.testId === "tweet";
      if (selector === "article") return node.tagName === "ARTICLE";
      if (selector === '[role="article"]') return node.attrs.role === "article";
      if (selector === '[data-testid="tweet"]') return node.testId === "tweet";
      if (selector === '[data-testid="User-Name"]') return node.testId === "User-Name";
      if (selector === '[data-testid="tweetText"]') return node.testId === "tweetText";
      if (selector === '[data-testid="socialContext"]') return node.testId === "socialContext";
      if (selector === "[lang]") return Boolean(node.attrs.lang);
      return false;
    };
    const result = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matches(child)) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function makePost({ id, handle = "SteamGamesPC", apps = [], quotedApps = [], repost = false, articleTestId = "tweet", postText = "" }) {
  const article = new MockElement("article", { testId: articleTestId });
  const author = new MockElement("div", { testId: "User-Name", text: `Steam Games PC @${handle}` });
  author.append(new MockElement("a", { href: `https://x.com/${handle}`, text: `@${handle}` }));
  const time = new MockElement("time", { attrs: { datetime: "2026-12-11T12:00:00.000Z" } });
  const status = new MockElement("a", { href: `https://x.com/${handle}/status/${id}` });
  status.append(time);
  const text = new MockElement("div", { testId: "tweetText", text: postText || `Free Steam games ${id}` });
  const ownLinks = apps.map((appId) => new MockElement("a", {
    href: "https://t.co/steam-link",
    attrs: { "data-expanded-url": `https://store.steampowered.com/app/${appId}/sample-game/` },
    text: "Steam Store"
  }));
  article.append(author, status, text, ...ownLinks);
  if (repost) article.append(new MockElement("div", { testId: "socialContext", text: "Retweeted" }));

  if (quotedApps.length) {
    const quote = new MockElement("article", { testId: "tweet" });
    const quoteAuthor = new MockElement("div", { testId: "User-Name", text: "Quoted User @AnotherAccount" });
    quoteAuthor.append(new MockElement("a", { href: "https://x.com/AnotherAccount", text: "@AnotherAccount" }));
    const quoteTime = new MockElement("time", { attrs: { datetime: "2026-12-11T11:00:00.000Z" } });
    const quoteStatus = new MockElement("a", { href: "https://x.com/AnotherAccount/status/1999999999999999999" });
    quoteStatus.append(quoteTime);
    const quoteLinks = quotedApps.map((appId) => new MockElement("a", {
      href: `https://store.steampowered.com/app/${appId}/quoted-game/`,
      text: "Quoted Steam link"
    }));
    quote.append(quoteAuthor, quoteStatus, new MockElement("div", { testId: "tweetText", text: "Quoted post" }), ...quoteLinks);
    article.append(quote);
  }
  return article;
}

function makeStatusOnlyPost({ id, appId }) {
  const article = new MockElement("article");
  article.append(
    new MockElement("a", { href: `https://x.com/SteamGamesPC/status/${id}` }),
    new MockElement("div", { attrs: { lang: "en" }, text: `Free Steam game ${id}` }),
    new MockElement("a", {
      href: "https://t.co/steam-link",
      attrs: { "data-expanded-url": `https://store.steampowered.com/app/${appId}/sparse-layout-game/` },
      text: "Steam Store"
    })
  );
  return article;
}

function descendants(root, selector) {
  return root.querySelectorAll(selector);
}

async function main() {
  const sample = makePost({ id: START_ID, apps: ["3026390"], quotedApps: ["8888888"] });
  const older = makePost({ id: OLDER_ID, apps: ["4606530"] });
  const extraOlderIds = Array.from({ length: 185 }, (_, index) => String(BigInt(OLDER_ID) - BigInt(index + 1)));
  const extraOlderPosts = extraOlderIds.map((id) => makePost({ id }));
  const screenshotAppIds = ["3411800", "4146300", "3344910", "5166830"];
  const newer = makePost({
    id: "2131400000000000000",
    apps: [],
    articleTestId: "",
    postText: "🎾 DEC 16 NEW FREE GAMES ON STEAM 🎾\n" +
      screenshotAppIds.map(id => `store.steampowered.com/app/${id}/Ga…`).join("\n")
  });
  newer.tagName = "DIV";
  newer.attrs.role = "article";
  const body = newer.children.pop();
  const wrapper = new MockElement("div", { attrs: { role: "link" } });
  wrapper.append(body);
  newer.append(wrapper);
  const quote = new MockElement("div", { attrs: { role: "link" } });
  quote.append(new MockElement("a", { href: "https://store.steampowered.com/app/9999999/" }));
  newer.append(quote);
  const statusOnlyId = "2131399000000000000";
  const statusOnlyAppId = "6990001";
  const statusOnly = makeStatusOnlyPost({ id: statusOnlyId, appId: statusOnlyAppId });
  const wrongAccount = makePost({ id: "2131300000000000000", handle: "SteamGamesPC_support", apps: ["9999999"] });
  wrongAccount.append(new MockElement("a", { href: "https://x.com/SteamGamesPC/status/2131284000000000000" }));
  wrongAccount.append(makeStatusOnlyPost({ id: "2131285000000000000", appId: "6990002" }));
  const repost = makePost({ id: "2131290000000000000", apps: ["6666666"], repost: true });
  const page = new MockElement("main");
  page.append(newer, statusOnly, wrongAccount, sample, repost);
  const scroller = { scrollTop: 900, scrollHeight: 100 };
  let scrollToTopCalls = 0;
  let scrollByCalls = 0;
  const document = {
    querySelectorAll: (selector) => descendants(page, selector),
    scrollingElement: scroller,
    documentElement: scroller
  };
  const stored = { posts: [{ id: "2131400000000000000", text: "", steamLinks: [] }] };
  const messages = [];
  let complete;
  const workflowDone = new Promise((resolve) => { complete = resolve; });
  let finishEmptyRun;
  const emptyRunDone = new Promise((resolve) => { finishEmptyRun = resolve; });
  const listeners = [];
  const browser = {
    storage: {
      local: {
        async get(keys) {
          if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, stored[key]]));
          if (typeof keys === "string") return { [keys]: stored[keys] };
          return { ...stored };
        },
        async set(values) {
          Object.assign(stored, values);
          if (values.collectorState?.phase === "error") finishEmptyRun(values.collectorState);
        }
      }
    },
    runtime: {
      onMessage: { addListener(listener) { listeners.push(listener); } },
      async sendMessage(message) {
        messages.push(message);
        if (message.type === "X_COLLECTION_DONE") complete(message);
        return { ok: true };
      }
    }
  };
  const context = vm.createContext({
    browser,
    document,
    location: { hostname: "x.com", pathname: "/SteamGamesPC", href: "https://x.com/SteamGamesPC" },
    window: {
      innerHeight: 800,
      scrollBy(_x, y) {
        scrollByCalls += 1;
        if (scrollByCalls === 1) assert(messages.some(m => m.type === "X_LINKS"), "queue Steam before scrolling ends");
        if (!page.children.length) return;
        scroller.scrollTop += y;
        if (scrollByCalls === 1) {
          page.append(older);
          wrapper.children = [];
        }
        else if (extraOlderPosts[scrollByCalls - 2]) page.append(extraOlderPosts[scrollByCalls - 2]);
      },
      scrollTo(_x, y) { scrollToTopCalls += 1; scroller.scrollTop = y; }
    },
    URL,
    setTimeout(callback) { callback(); return 0; }
  });
  const collectorPath = path.join(projectRoot, "firefox-extension", "x-collector.js");
  vm.runInContext(fs.readFileSync(collectorPath, "utf8"), context, { filename: collectorPath });
  assert.equal(listeners.length, 1, "collector installs its message listener");

  const started = listeners[0]({ type: "X_START", tabId: 7 });
  await started;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("collector did not finish the no-ID scan")), 2000);
    workflowDone.then((result) => {
      clearTimeout(timeout);
      resolve(result);
    }, reject);
  });

  const posts = stored.posts || [];
  const batches = messages.filter(m => m.type === "X_LINKS");
  assert.equal(batches.length, 2, "only new discoveries trigger live checks");
  assert.deepEqual(Array.from(batches[1].appIds), ["4606530"]);
  const ids = Array.from(posts, (post) => String(post.id));
  assert(!ids.includes("2131284000000000000"), "a reference cannot override another author's timestamp");
  assert(ids.includes("2131400000000000000"), "role-based posts are scanned alongside ordinary articles");
  assert.match(posts[0].text, /NEW FREE GAMES/, "recover an empty saved body and retain it after the card unloads");
  assert.deepEqual(ids, ["2131400000000000000", statusOnlyId, START_ID, OLDER_ID, ...extraOlderIds], "all dynamically loaded original posts are saved in descending order without a scroll cutoff");
  assert.deepEqual(Array.from(posts[0].steamLinks), screenshotAppIds.map((appId) => `https://store.steampowered.com/app/${appId}/`), "extract the four visible Dec 16 URLs without expanded attributes or quote links");
  assert.deepEqual(Array.from(posts[1].steamLinks), [`https://store.steampowered.com/app/${statusOnlyAppId}/`], "an exact account status link identifies a post even without X author or timestamp markup");
  assert.deepEqual(Array.from(posts[2].steamLinks), ["https://store.steampowered.com/app/3026390/"], "the expanded Steam URL is extracted and nested quote links are ignored");
  assert.equal(stored.collectorState.phase, "done", "the collector reports a completed scan");
  assert.equal(stored.collectorState.scope, "all-history", "the collector scans without a user-supplied starting ID");
  assert(stored.collectorState.visibleCards > 0, "the scan retains visible-card diagnostics for the popup");
  assert(stored.collectorState.canonicalStatusLinks > 0, "the scan retains canonical account-link diagnostics for the popup");
  assert(stored.collectorState.matchingAuthors > 0, "the scan retains author-match diagnostics for the popup");
  assert.equal(scrollToTopCalls, 1, "the collector starts at the newest end of the profile timeline");
  assert(scrollByCalls > 180, "the collector continues scrolling beyond the old 180-scroll limit");
  assert.equal(stored.collectorState.count, 4 + extraOlderPosts.length, "the saved count includes all dynamically loaded original posts");
  assert(messages.some((message) => message.type === "X_COLLECTION_DONE" && message.scanId === batches[0].scanId), "completion closes the live queue without replaying the scan");

  page.children = [];
  await listeners[0]({ type: "X_START", tabId: 7 });
  const emptyState = await emptyRunDone;
  assert.equal(emptyState.phase, "error", "an empty profile scan reports an actionable error");
  assert.match(emptyState.message, /0 cards, 0 status-link cards, 0 canonical @SteamGamesPC status links, 0 matching original authors, 0 Steam links\); the page stopped moving/, "the empty-state error reports parser counts after scrolling stalls");
  assert.equal(emptyState.scrolls, 9, "an empty feed is stopped by eight actual no-movement scans, not an arbitrary ten-scan cap");

  console.log("X collector regression passed: screenshot links, status-only authorship, diagnostics, no-ID scrolling beyond 180 loads, and exact-account filtering.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
