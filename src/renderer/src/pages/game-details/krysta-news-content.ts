function safeImage(value: string) {
  try {
    const expanded = value
      .trim()
      .replace(
        /\{STEAM_CLAN_IMAGE\}/gi,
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
      /\{STEAM_CLAN_IMAGE\}\/[^\s"'<>[\]]+\.(?:jpg|jpeg|png|webp|gif)/i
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
    .replace(
      /\[\/?(?:img|b|i|u|s|strike|spoiler|noparse|code|url|td|th|previewyoutube|youtube|video)(?:[=\s][^\]]*)?\]/gi,
      ""
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { image, content };
}

