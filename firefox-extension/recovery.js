"use strict";

globalThis.postRecovery = {
  url(id) {
    if (!/^\d{8,24}$/.test(id)) throw new Error("Invalid post ID");
    return `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=1`;
  },
  parse(id, item) {
    if (item?.id_str !== id || item.user?.screen_name?.toLowerCase() !== "steamgamespc" ||
        item.retweeted_status || item.retweeted_status_id_str || !item.text || /^RT @/i.test(item.text)) return null;
    const links = new Set();
    for (const entity of item.entities?.urls || []) {
      const match = entity.expanded_url?.match(/^https?:\/\/store\.steampowered\.com\/app\/(\d+)(?:[/?#]|$)/i);
      if (match) links.add(`https://store.steampowered.com/app/${match[1]}/`);
    }
    return { id, fromEmbed: true, handle: "@SteamGamesPC", url: `https://x.com/SteamGamesPC/status/${id}`,
      text: item.text, createdAt: item.created_at || "", steamLinks: [...links] };
  }
};
