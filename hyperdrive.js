(() => {
  const DEFAULT_WISP_ENDPOINT = "wss://wisp.mercurywork.shop/";

  class HyperdriveVFS {
    constructor(prefix = "/__hyperdrive") {
      this.prefix = prefix.replace(/\/+$/, "");
      this.files = new Map(); // virtualPath -> { blob, url, mime, originalUrl, updatedAt }
    }

    toVirtualPath(rawUrl) {
      const parsed = new URL(rawUrl);
      let cleanPath = parsed.pathname;
      if (cleanPath.endsWith("/")) {
        cleanPath += "index.html";
      }
      if (!cleanPath.startsWith("/")) {
        cleanPath = "/" + cleanPath;
      }
      const queryTag = parsed.search
        ? "__q_" + btoa(unescape(encodeURIComponent(parsed.search))).replace(/[^a-zA-Z0-9]/g, "")
        : "";
      return `${this.prefix}/${parsed.hostname}${cleanPath}${queryTag}`;
    }

    put(originalUrl, blob, mimeType = "") {
      const vPath = this.toVirtualPath(originalUrl);
      const existing = this.files.get(vPath);
      if (existing?.url) {
        URL.revokeObjectURL(existing.url);
      }
      const finalBlob = mimeType ? new Blob([blob], { type: mimeType }) : blob;
      const objectUrl = URL.createObjectURL(finalBlob);
      const entry = {
        vPath,
        originalUrl,
        blob: finalBlob,
        objectUrl,
        mime: finalBlob.type || mimeType || "application/octet-stream",
        savedAt: Date.now()
      };
      this.files.set(vPath, entry);
      return entry;
    }

    getByOriginalUrl(originalUrl) {
      return this.files.get(this.toVirtualPath(originalUrl)) || null;
    }

    tree() {
      return Array.from(this.files.values()).map((f) => ({
        path: f.vPath,
        source: f.originalUrl,
        type: f.mime,
        size: f.blob.size
      }));
    }
  }

  class Hyperdrive {
    constructor(options = {}) {
      this.wispUrl = options.wispUrl || DEFAULT_WISP_ENDPOINT;
      this.wispVersion = 2;
      this.vfs = new HyperdriveVFS(options.vfsPrefix || "/__hyperdrive");
      this.baseUrl = options.baseUrl || null;
      this.wispSocket = null;
      this.ready = false;
      this._initWispV2();
    }

    _initWispV2() {
      try {
        // Connect to MercuryWorkshop Wisp v2 endpoint using Wisp v2 subprotocol negotiation
        this.wispSocket = new WebSocket(this.wispUrl, ["wisp-v2"]);
        this.wispSocket.binaryType = "arraybuffer";
        this.wispSocket.addEventListener("open", () => {
          this.ready = true;
          // Wisp v2 stream 0 handshake frame (version 2 marker)
          const handshake = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x02]);
          this.wispSocket.send(handshake.buffer);
        });
        this.wispSocket.addEventListener("close", () => {
          this.ready = false;
        });
      } catch (_) {
        this.ready = false;
      }

      if (window.libcurl && typeof window.libcurl.set_websocket === "function") {
        window.libcurl.set_websocket(this.wispUrl, { wisp_version: this.wispVersion });
      }
    }

    resolveUrl(input, base = this.baseUrl || window.location.href) {
      if (!input || input.startsWith("data:") || input.startsWith("blob:") || input.startsWith("javascript:")) {
        return input;
      }
      return new URL(input, base).href;
    }

    async fetchRaw(targetUrl, init = {}) {
      const resolved = this.resolveUrl(targetUrl);
      if (window.libcurl && typeof window.libcurl.fetch === "function") {
        return window.libcurl.fetch(resolved, init);
      }
      return fetch(resolved, init);
    }

    async fetchAsset(targetUrl, options = {}) {
      const resolved = this.resolveUrl(targetUrl);
      if (!options.force && this.vfs.getByOriginalUrl(resolved)) {
        return this.vfs.getByOriginalUrl(resolved);
      }

      const response = await this.fetchRaw(resolved, options.init || {});
      if (!response.ok) {
        throw new Error(`Hyperdrive failed to fetch ${resolved} (${response.status})`);
      }

      const contentType = response.headers.get("content-type") || "";
      const buffer = await response.arrayBuffer();

      if (contentType.includes("text/css") || resolved.endsWith(".css")) {
        const cssText = new TextDecoder().decode(buffer);
        const rewrittenCss = await this.rewriteCssUrls(cssText, resolved);
        return this.vfs.put(resolved, new Blob([rewrittenCss], { type: "text/css" }), "text/css");
      }

      return this.vfs.put(resolved, new Blob([buffer], { type: contentType }), contentType);
    }

    async rewriteCssUrls(cssText, cssBaseUrl) {
      const urlRegex = /url\(\s*(['"]?)([^'"()]+)\1\s*\)/gi;
      const matches = [...cssText.matchAll(urlRegex)];
      let output = cssText;

      for (const match of matches) {
        const rawRef = match[2].trim();
        if (!rawRef || rawRef.startsWith("data:") || rawRef.startsWith("blob:")) continue;
        try {
          const absAssetUrl = this.resolveUrl(rawRef, cssBaseUrl);
          const entry = await this.fetchAsset(absAssetUrl);
          output = output.replace(match[0], `url("${entry.objectUrl}")`);
        } catch (_) {
          // Leave untouched if an individual stylesheet asset cannot be fetched
        }
      }
      return output;
    }

    async rewriteSrcset(srcsetValue, baseUrl) {
      const parts = srcsetValue.split(",").map((s) => s.trim()).filter(Boolean);
      const rewritten = [];

      for (const part of parts) {
        const [urlToken, descriptor] = part.split(/\s+/, 2);
        try {
          const entry = await this.fetchAsset(this.resolveUrl(urlToken, baseUrl));
          rewritten.push(descriptor ? `${entry.objectUrl} ${descriptor}` : entry.objectUrl);
        } catch (_) {
          rewritten.push(part);
        }
      }
      return rewritten.join(", ");
    }

    async hydrateDom(root = document, baseUrl = this.baseUrl) {
      if (!baseUrl) return;

      // 1. Rewrite inline <style> blocks (background images, custom CSS url() assets)
      const styles = [...root.querySelectorAll("style")];
      for (const styleEl of styles) {
        if (styleEl.textContent && styleEl.textContent.includes("url(")) {
          styleEl.textContent = await this.rewriteCssUrls(styleEl.textContent, baseUrl);
        }
      }

      // 2. Rewrite <link rel="stylesheet" | "icon" | "apple-touch-icon">
      const links = [...root.querySelectorAll("link[href]")];
      for (const linkEl of links) {
        const rel = (linkEl.getAttribute("rel") || "").toLowerCase();
        const absHref = this.resolveUrl(linkEl.getAttribute("href"), baseUrl);
        if (rel.includes("stylesheet") || rel.includes("icon")) {
          try {
            const entry = await this.fetchAsset(absHref);
            linkEl.setAttribute("href", entry.objectUrl);
          } catch (_) {}
        }
      }

      // 3. Rewrite <img> src and srcset (logos, thumbnails, Apple/Google graphics, game art)
      const imgs = [...root.querySelectorAll("img")];
      for (const imgEl of imgs) {
        const src = imgEl.getAttribute("src");
        if (src) {
          try {
            const entry = await this.fetchAsset(this.resolveUrl(src, baseUrl));
            imgEl.setAttribute("src", entry.objectUrl);
          } catch (_) {}
        }
        const srcset = imgEl.getAttribute("srcset");
        if (srcset) {
          imgEl.setAttribute("srcset", await this.rewriteSrcset(srcset, baseUrl));
        }
      }

      // 4. Rewrite inline style="..." background/image references
      const styledNodes = [...root.querySelectorAll("[style*='url(']")];
      for (const node of styledNodes) {
        const currentStyle = node.getAttribute("style");
        if (currentStyle) {
          node.setAttribute("style", await this.rewriteCssUrls(currentStyle, baseUrl));
        }
      }
    }

    async loadWebsite(targetPageUrl, container = document.getElementById("hyperdrive-stage")) {
      const absPageUrl = this.resolveUrl(targetPageUrl, window.location.origin);
      this.baseUrl = absPageUrl;

      const resp = await this.fetchRaw(absPageUrl);
      const html = await resp.text();
      this.vfs.put(absPageUrl, new Blob([html], { type: "text/html" }), "text/html");

      if (container) {
        container.innerHTML = html;
        await this.hydrateDom(container, absPageUrl);
      }

      return this.vfs.tree();
    }

    installHooks() {
      const self = this;
      const nativeFetch = window.fetch.bind(window);

      window.fetch = async (input, init) => {
        const raw = typeof input === "string" ? input : input.url;
        const resolved = self.resolveUrl(raw);
        if (resolved.startsWith(window.location.origin) && !resolved.includes("/__hyperdrive/")) {
          return nativeFetch(input, init);
        }
        const entry = await self.fetchAsset(resolved, { init });
        return nativeFetch(entry.objectUrl, init);
      };

      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              self.hydrateDom(node, self.baseUrl).catch(() => {});
            }
          }
        }
      });

      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  window.Hyperdrive = Hyperdrive;
  window.hyperdrive = new Hyperdrive();
  window.hyperdrive.installHooks();
})();
