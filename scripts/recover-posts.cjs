"use strict";
const fs = require("node:fs");
const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
require("../firefox-extension/recovery.js");

async function main() {
  const { posts } = JSON.parse(fs.readFileSync(process.env.EXPORT_FILE, "utf8"));
  const file = "firefox-extension/recovered-posts.json";
  const cache = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const ids = [...new Set(posts.filter(p => p.handle === "@SteamGamesPC" &&
    p.url === `https://x.com/SteamGamesPC/status/${p.id}` && /^\d{8,24}$/.test(p.id)).map(p => p.id))];
  const missing = ids.filter(id => !cache[id]);
  console.log("Requested", ids.length, "uncached", missing.length);
  for (let i = 0; i < missing.length; i += 3) {
    const batch = missing.slice(i, i + 3);
    const results = await Promise.allSettled(batch.map(async id => {
      const { stdout } = await execFile("curl", ["-fsS", "--retry", "2", "--retry-all-errors", "--max-time", "12", postRecovery.url(id)]);
      const post = postRecovery.parse(id, JSON.parse(stdout));
      if (post) cache[id] = post;
      else console.log(id, "no verified original");
    }));
    results.forEach((r, j) => {
      if (r.status === "rejected") console.log(batch[j], r.reason.stderr || "invalid response");
    });
    fs.writeFileSync(file + ".tmp", JSON.stringify(cache), { mode: 0o600, flag: "wx" });
    fs.renameSync(file + ".tmp", file);
    if (results.some(r => /429|Could not resolve/.test(r.reason?.stderr))) throw Error("Recovery interrupted");
  }
  const found = ids.map(id => cache[id]).filter(Boolean);
  console.log("Verified", found.length, "unique Steam apps", new Set(found.flatMap(p => p.steamLinks)).size);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
