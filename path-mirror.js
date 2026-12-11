const MIRROR_PREFIX = "/hyperdrive/fs";

/**
 * Converts a target URL into a deterministic path preserving its directory/file structure:
 * https://cdn.example.com/static/img/logo.png
 * -> /hyperdrive/fs/https/cdn.example.com/static/img/logo.png
 */
export function toMirroredPath(targetUrl, baseUrl = window.location.href) {
  const resolved = new URL(targetUrl, baseUrl);
  const protocol = resolved.protocol.replace(":", "");
  const host = resolved.host;
  let pathname = resolved.pathname || "/";
  if (pathname.endsWith("/")) {
    pathname = `${pathname}index.html`;
  }
  return `${MIRROR_PREFIX}/${protocol}/${host}${pathname}${resolved.search}`;
}

/**
 * Reverses a /hyperdrive/fs/<proto>/<host>/... path back into the original URL.
 */
export function fromMirroredPath(mirroredPath) {
  const urlObj = new URL(mirroredPath, self.location?.origin || "http://localhost");
  const prefix = `${MIRROR_PREFIX}/`;
  if (!urlObj.pathname.startsWith(prefix)) return null;

  const rest = urlObj.pathname.slice(prefix.length);
  const firstSlash = rest.indexOf("/");
  const secondSlash = rest.indexOf("/", firstSlash + 1);
  if (firstSlash === -1 || secondSlash === -1) return null;

  const protocol = rest.slice(0, firstSlash);
  const host = rest.slice(firstSlash + 1, secondSlash);
  const pathPart = rest.slice(secondSlash);
  return `${protocol}://${host}${pathPart}${urlObj.search}`;
}

/**
 * Rewrites CSS url(...) references (for background images, icons, and stylesheets)
 * so they point into the mirrored path structure.
 */
export function rewriteCssUrls(cssText, stylesheetUrl) {
  return cssText.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (match, quote, rawUrl) => {
    const trimmed = rawUrl.trim();
    if (
      !trimmed ||
      trimmed.startsWith("data:") ||
      trimmed.startsWith("blob:") ||
      trimmed.startsWith("#")
    ) {
      return match;
    }
    const mirrored = toMirroredPath(trimmed, stylesheetUrl);
    return `url(${quote}${mirrored}${quote})`;
  });
}

/**
 * Rewrites HTML image/asset attributes and inline styles to preserve file paths.
 */
export function rewriteHtmlAssets(htmlText, pageUrl) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlText, "text/html");

  const attrMap = [
    ["img", "src"],
    ["img", "data-src"],
    ["source", "src"],
    ["video", "poster"],
    ["script", "src"],
    ["link", "href"],
  ];

  for (const [selector, attr] of attrMap) {
    for (const el of doc.querySelectorAll(selector)) {
      const val = el.getAttribute(attr);
      if (val && !val.startsWith("data:") && !val.startsWith("blob:")) {
        el.setAttribute(attr, toMirroredPath(val, pageUrl));
      }
    }
  }

  for (const el of doc.querySelectorAll("img[srcset], source[srcset]")) {
    const srcset = el.getAttribute("srcset");
    if (!srcset) continue;
    const rewritten = srcset
      .split(",")
      .map((entry) => {
        const parts = entry.trim().split(/\s+/);
        if (!parts[0]) return entry;
        parts[0] = toMirroredPath(parts[0], pageUrl);
        return parts.join(" ");
      })
      .join(", ");
    el.setAttribute("srcset", rewritten);
  }

  for (const el of doc.querySelectorAll("[style]")) {
    el.setAttribute("style", rewriteCssUrls(el.getAttribute("style"), pageUrl));
  }

  for (const styleTag of doc.querySelectorAll("style")) {
    styleTag.textContent = rewriteCssUrls(styleTag.textContent || "", pageUrl);
  }

  return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
}
