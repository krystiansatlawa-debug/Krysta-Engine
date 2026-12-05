function safeImage(value: string) {
  try {
    const expanded = value
      .trim()
      .replace(
        /\{STEAM_CLAN_(?:LOC_)?IMAGE\}/gi,
        "https://clan.fastly.steamstatic.com/images"
      )
      .replace(
        /\{STEAM_APP_IMAGE\}/gi,
        "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps"
      )
      .replace(/^\/\//, "https://");
    const url = new URL(expanded);
    if (
      url.protocol === "https:" &&
      /(^|\.)(steamstatic\.com|akamaihd\.net|steamcommunity\.com|steamusercontent\.com|steamcdn-a\.akamaihd\.net|steamcontent\.com)$/.test(
        url.hostname
      )
    )
      return url.href;
  } catch {
    /* no valid image */
  }
  return "";
}
export function parseContent(contents: string) {
  const bbImages =
    /\[img(?:\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))|=([^\]]+))?\]([\s\S]*?)\[\/img\]/gi;
  let image = "";
  const decoded = contents
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
  const withoutImages = decoded.replace(
    bbImages,
    (_match, doubleQuoted, singleQuoted, unquoted, assigned, body) => {
      if (!image)
        image = safeImage(
          (
            doubleQuoted ||
            singleQuoted ||
            unquoted ||
            assigned ||
            body ||
            ""
          ).trim()
        );
      return "\n";
    }
  );
  const doc = new DOMParser().parseFromString(withoutImages, "text/html");
  doc
    .querySelectorAll("script,style,iframe,object,template")
    .forEach((node) => node.remove());
  if (!image) {
    for (const node of doc.querySelectorAll("img")) {
      image = safeImage(
        node.getAttribute("src") || node.getAttribute("data-src") || ""
      );
      if (image) break;
    }
  }
  if (!image) {
    const clan = decoded.match(
      /\{STEAM_CLAN_(?:LOC_)?IMAGE\}\/[^\s"'<>[\]]+\.(?:jpg|jpeg|png|webp|gif)/i
    )?.[0];
    if (clan) image = safeImage(clan);
  }
  doc.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
  doc
    .querySelectorAll("p,li,h1,h2,h3,div")
    .forEach((node) => node.append("\n"));
  const content = (doc.body.textContent ?? "")
    .replace(bbImages, "\n")
    .replace(
      /\[(?:\/?(?:p|h[1-6]|list|olist|quote|table|tr|br|hr))(?:[=\s][^\]]*)?\]/gi,
      "\n"
    )
    .replace(/\[\*\]/g, "\n• ")
    .replace(/\[\/\*\]/g, "")
    .replace(
      /\[\/?(?:img|b|i|u|s|strike|spoiler|noparse|code|url|td|th|previewyoutube|youtube|video)(?:[=\s][^\]]*)?\]/gi,
      ""
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { image, content };
}


export type NewsBlock = { type: "text" | "heading"; text: string } | { type: "image"; src: string };

// Keep article artwork in its original position, without injecting remote HTML.
export function parseNewsBlocks(contents: string): NewsBlock[] {
  const blocks: NewsBlock[] = [];
  const normalized = contents
    .replace(/\[img(?:\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))|=([^\]]+))?\]([\s\S]*?)\[\/img\]/gi,
      (_match, a, b, c, d, body) => {
        const src = safeImage(a || b || c || d || body || "");
        return src ? '<img src="' + src.replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '">' : "";
      })
    .replace(/\[h[1-6]\]/gi, "<h2>").replace(/\[\/h[1-6]\]/gi, "</h2>")
    .replace(/\[(?:\/?p|br|hr|\/?list|\/?olist)\]/gi, "\n")
    .replace(/\[\*\]/g, "\n• ").replace(/\[\/\*\]/g, "")
    .replace(/\[\/?(?:b|i|u|s|strike|spoiler|noparse|code|url|quote|table|tr|td|th|previewyoutube|youtube|video)(?:[=\s][^\]]*)?\]/gi, "");
  const doc = new DOMParser().parseFromString(normalized, "text/html");
  doc.querySelectorAll("script,style,iframe,object,embed,template,video,audio,svg").forEach(n => n.remove());
  let pending = "";
  const flush = () => {
    const value = pending.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (value) blocks.push({type:"text", text:value});
    pending = "";
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) { pending += node.textContent ?? ""; return; }
    if (!(node instanceof Element)) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "img") {
      const src = safeImage(node.getAttribute("src") || node.getAttribute("data-src") || "");
      if (src) { flush(); blocks.push({type:"image",src}); }
      return;
    }
    if (/^h[1-6]$/.test(tag)) {
      flush(); const value = node.textContent?.trim();
      if (value) blocks.push({type:"heading",text:value});
      return;
    }
    if (tag === "br" || tag === "hr") { pending += "\n"; return; }
    if (tag === "li") pending += "\n• ";
    for (const child of node.childNodes) walk(child);
    if (/^(p|div|li|ul|ol|blockquote|section|tr)$/.test(tag)) pending += "\n\n";
  };
  for (const child of doc.body.childNodes) walk(child);
  flush();
  return blocks;
}
