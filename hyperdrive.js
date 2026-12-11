(() => {
  const DEFAULT_WISP_ENDPOINT = "wss://wisp.mercurywork.shop/";
  const GAME_ASSET_EXT_RE =
    /(['"`])((?:\.\.?\/|\/)[^'"`\s?#]+\.(?:wasm|data|mem|unityweb|bundle|pck|json|xml|png|jpg|jpeg|webp|gif|svg|mp3|ogg|wav|m4a|bin))(\?[^'"`\s`]*)?\1/gi;

  class HyperdriveVFS {
    constructor(prefix = "/__hyperdrive") {
      this.prefix = prefix.replace(/\/+$/, "");
      this.files = new Map();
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
      if (existing?.objectUrl) {
        URL.revokeObjectURL(existing.objectUrl);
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

    clear() {
      for (const entry of this.files.values()) {
        if (entry?.objectUrl) {
          URL.revokeObjectURL(entry.objectUrl);
        }
      }
      this.files.clear();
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
      this._libcurlReadyPromise = null;
      this._nativeFetch = window.fetch.bind(window);
      this._observer = null;
      this._rewrittenFrames = new WeakSet();
      this._rewrittenScripts = new WeakSet();
      this._hydratedNodes = new WeakSet();
      this._inFlightAssets = new Map();
      this._hydrationDepth = 0;
      this._initWispV2();
    }

    formatError(err) {
      if (typeof err === "number" && window.libcurl && typeof window.libcurl.get_error_string === "function") {
        return `${err} (${window.libcurl.get_error_string(err)})`;
      }
      return err && err.message ? err.message : String(err);
    }

    async ensureLibcurlReady() {
      if (this._libcurlReadyPromise) {
        return this._libcurlReadyPromise;
      }

      this._libcurlReadyPromise = (async () => {
        if (!window.libcurl) {
          await new Promise((resolve, reject) => {
            const cleanup = () => {
              window.removeEventListener("libcurl_load", onLoad);
              window.removeEventListener("libcurl_abort", onAbort);
              clearTimeout(timer);
            };
            const onLoad = () => {
              cleanup();
              resolve();
            };
            const onAbort = () => {
              cleanup();
              reject(new Error("libcurl_abort event fired while loading libcurl.js"));
            };
            const timer = setTimeout(() => {
              cleanup();
              resolve();
            }, 2000);

            window.addEventListener("libcurl_load", onLoad, { once: true });
            window.addEventListener("libcurl_abort", onAbort, { once: true });
          });
        }

        if (window.libcurl && typeof window.libcurl.load_wasm === "function") {
          await window.libcurl.load_wasm();
        }

        if (window.libcurl && typeof window.libcurl.set_websocket === "function") {
          window.libcurl.set_websocket(this.wispUrl, { wisp_version: this.wispVersion });
        }

        this.ready = true;
      })().catch((err) => {
        this._libcurlReadyPromise = null;
        throw new Error(this.formatError(err));
      });

      return this._libcurlReadyPromise;
    }

    _initWispV2() {
      try {
        this.wispSocket = new WebSocket(this.wispUrl, ["wisp-v2"]);
        this.wispSocket.binaryType = "arraybuffer";
        this.wispSocket.addEventListener("open", () => {
          const handshake = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x02]);
          this.wispSocket.send(handshake.buffer);
        });
      } catch (_) {}

      this.ensureLibcurlReady().catch(() => {});
    }

    resolveUrl(input, base = this.baseUrl || window.location.href) {
      if (
        !input ||
        input.startsWith("data:") ||
        input.startsWith("blob:") ||
        input.startsWith("javascript:") ||
        input.startsWith("about:")
      ) {
        return input;
      }
      return new URL(input, base).href;
    }

    async fetchRaw(targetUrl, init = {}) {
      const resolved = this.resolveUrl(targetUrl);
      await this.ensureLibcurlReady();

      if (window.libcurl && typeof window.libcurl.fetch === "function") {
        try {
          return await window.libcurl.fetch(resolved, init);
        } catch (err) {
          throw new Error(`libcurl.fetch failed for ${resolved}: ${this.formatError(err)}`);
        }
      }
      return this._nativeFetch(resolved, init);
    }

    async fetchAsset(targetUrl, options = {}) {
      const resolved = this.resolveUrl(targetUrl);
      if (!resolved || resolved.startsWith("blob:") || resolved.startsWith("data:")) {
        return null;
      }

      if (!options.force) {
        const cached = this.vfs.getByOriginalUrl(resolved);
        if (cached) return cached;
      }

      if (this._inFlightAssets.has(resolved)) {
        return this._inFlightAssets.get(resolved);
      }

      const promise = (async () => {
        try {
          const response = await this.fetchRaw(resolved, options.init || {});
          if (!response.ok) {
            throw new Error(`Hyperdrive failed to fetch ${resolved} (${response.status})`);
          }

          const contentType = response.headers.get("content-type") || "";
          const buffer = await response.arrayBuffer();

          if (contentType.includes("text/css") || /\.css(\?|$)/i.test(resolved)) {
            const cssText = new TextDecoder().decode(buffer);
            const rewrittenCss = await this.rewriteCssUrls(cssText, resolved);
            return this.vfs.put(resolved, new Blob([rewrittenCss], { type: "text/css" }), "text/css");
          }

          if (
            contentType.includes("javascript") ||
            contentType.includes("ecmascript") ||
            /\.m?js(\?|$)/i.test(resolved)
          ) {
            const jsText = new TextDecoder().decode(buffer);
            const rewrittenJs = await this.rewriteScriptCode(jsText, resolved);
            return this.vfs.put(
              resolved,
              new Blob([rewrittenJs], { type: "application/javascript" }),
              "application/javascript"
            );
          }

          return this.vfs.put(resolved, new Blob([buffer], { type: contentType }), contentType);
        } finally {
          this._inFlightAssets.delete(resolved);
        }
      })();

      this._inFlightAssets.set(resolved, promise);
      return promise;
    }

    async rewriteScriptCode(codeText, scriptBaseUrl) {
      const matches = [...codeText.matchAll(GAME_ASSET_EXT_RE)];
      if (!matches.length) return codeText;

      const replacements = new Map();
      for (const match of matches) {
        const quote = match[1];
        const relPath = match[2];
        const query = match[3] || "";
        const fullLiteral = match[0];
        if (replacements.has(fullLiteral)) continue;

        const targetAssetUrl = this.resolveUrl(relPath + query, scriptBaseUrl);
        try {
          const entry = await this.fetchAsset(targetAssetUrl);
          if (entry?.objectUrl) {
            replacements.set(fullLiteral, `${quote}${entry.objectUrl}${quote}`);
          }
        } catch (_) {}
      }

      if (!replacements.size) return codeText;

      return codeText.replace(GAME_ASSET_EXT_RE, (fullLiteral) =>
        replacements.has(fullLiteral) ? replacements.get(fullLiteral) : fullLiteral
      );
    }

    async rewriteCssUrls(cssText, cssBaseUrl) {
      const urlRegex = /url\(\s*(['"]?)([^'"()]+)\1\s*\)/gi;
      const matches = [...cssText.matchAll(urlRegex)];
      if (!matches.length) return cssText;

      const replacements = new Map();
      for (const match of matches) {
        const rawRef = match[2].trim();
        if (!rawRef || rawRef.startsWith("data:") || rawRef.startsWith("blob:")) continue;
        if (replacements.has(match[0])) continue;
        try {
          const absAssetUrl = this.resolveUrl(rawRef, cssBaseUrl);
          const entry = await this.fetchAsset(absAssetUrl);
          if (entry?.objectUrl) {
            replacements.set(match[0], `url("${entry.objectUrl}")`);
          }
        } catch (_) {}
      }

      if (!replacements.size) return cssText;

      return cssText.replace(urlRegex, (fullMatch) =>
        replacements.has(fullMatch) ? replacements.get(fullMatch) : fullMatch
      );
    }

    async rewriteSrcset(srcsetValue, baseUrl) {
      const parts = srcsetValue.split(",").map((s) => s.trim()).filter(Boolean);
      const rewritten = [];

      for (const part of parts) {
        const [urlToken, descriptor] = part.split(/\s+/, 2);
        if (!urlToken || urlToken.startsWith("blob:") || urlToken.startsWith("data:")) {
          rewritten.push(part);
          continue;
        }
        try {
          const entry = await this.fetchAsset(this.resolveUrl(urlToken, baseUrl));
          rewritten.push(entry?.objectUrl ? (descriptor ? `${entry.objectUrl} ${descriptor}` : entry.objectUrl) : part);
        } catch (_) {
          rewritten.push(part);
        }
      }
      return rewritten.join(", ");
    }

    buildFrameSrcdoc(frameUrl, rawHtml) {
      const escapedBase = frameUrl.replace(/"/g, "&quot;");
      const bridgeScript = `
        <script>
          (function() {
            const parentHd = window.parent && window.parent.hyperdrive;
            if (!parentHd) return;
            const frameBase = ${JSON.stringify(frameUrl)};
            const nativeFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const raw = typeof input === "string" ? input : input.url;
              if (!raw || raw.startsWith("blob:") || raw.startsWith("data:")) {
                return nativeFetch(input, init);
              }
              const resolved = parentHd.resolveUrl(raw, frameBase);
              const entry = await parentHd.fetchAsset(resolved, { init });
              return nativeFetch(entry ? entry.objectUrl : resolved, init);
            };
          })();
        <\/script>
      `;

      if (/<head[^>]*>/i.test(rawHtml)) {
        return rawHtml.replace(
          /<head([^>]*)>/i,
          `<head$1><base href="${escapedBase}">${bridgeScript}`
        );
      }
      return `<head><base href="${escapedBase}">${bridgeScript}</head>${rawHtml}`;
    }

    async rewriteIframe(iframeEl, baseUrl = this.baseUrl) {
      if (!iframeEl || this._rewrittenFrames.has(iframeEl)) return;
      const rawSrc = iframeEl.getAttribute("src");
      if (!rawSrc || rawSrc.startsWith("blob:") || rawSrc.startsWith("data:")) return;

      this._rewrittenFrames.add(iframeEl);
      const resolvedFrameUrl = this.resolveUrl(rawSrc, baseUrl);

      try {
        const resp = await this.fetchRaw(resolvedFrameUrl);
        const frameHtml = await resp.text();
        this.vfs.put(resolvedFrameUrl, new Blob([frameHtml], { type: "text/html" }), "text/html");
        iframeEl.removeAttribute("src");
        iframeEl.setAttribute("srcdoc", this.buildFrameSrcdoc(resolvedFrameUrl, frameHtml));
      } catch (_) {}
    }

    async loadPageIntoFrame(targetUrl, iframeEl) {
      if (!iframeEl) return null;
      const resolvedUrl = this.resolveUrl(targetUrl, window.location.origin);
      this.baseUrl = resolvedUrl;

      const resp = await this.fetchRaw(resolvedUrl);
      const html = await resp.text();
      this.vfs.put(resolvedUrl, new Blob([html], { type: "text/html" }), "text/html");

      iframeEl.removeAttribute("src");
      iframeEl.srcdoc = this.buildFrameSrcdoc(resolvedUrl, html);
      return this.vfs.tree();
    }

    async hydrateDom(root = document, baseUrl = this.baseUrl) {
      if (!baseUrl || this._hydrationDepth > 3) return;
      const targetRoot = root && (root.nodeType === Node.ELEMENT_NODE || root === document) ? root : null;
      if (!targetRoot) return;
      if (targetRoot !== document && this._hydratedNodes.has(targetRoot)) return;

      this._hydrationDepth += 1;
      if (this._observer) this._observer.disconnect();
      try {
        if (targetRoot !== document) {
          this._hydratedNodes.add(targetRoot);
        }

        const styles = [...targetRoot.querySelectorAll("style")];
        for (const styleEl of styles) {
          if (this._hydratedNodes.has(styleEl)) continue;
          this._hydratedNodes.add(styleEl);
          if (styleEl.textContent && styleEl.textContent.includes("url(")) {
            styleEl.textContent = await this.rewriteCssUrls(styleEl.textContent, baseUrl);
          }
        }

        const links = [...targetRoot.querySelectorAll("link[href]")];
        for (const linkEl of links) {
          if (this._hydratedNodes.has(linkEl)) continue;
          this._hydratedNodes.add(linkEl);
          const href = linkEl.getAttribute("href");
          if (!href || href.startsWith("blob:") || href.startsWith("data:")) continue;
          const rel = (linkEl.getAttribute("rel") || "").toLowerCase();
          if (rel.includes("stylesheet") || rel.includes("icon")) {
            try {
              const entry = await this.fetchAsset(this.resolveUrl(href, baseUrl));
              if (entry?.objectUrl) {
                linkEl.setAttribute("href", entry.objectUrl);
              }
            } catch (_) {}
          }
        }

        const mediaEls = [...targetRoot.querySelectorAll("img, source, video, audio")];
        for (const el of mediaEls) {
          if (this._hydratedNodes.has(el)) continue;
          this._hydratedNodes.add(el);

          const src = el.getAttribute("src");
          if (src && !src.startsWith("blob:") && !src.startsWith("data:")) {
            try {
              const entry = await this.fetchAsset(this.resolveUrl(src, baseUrl));
              if (entry?.objectUrl) {
                el.setAttribute("src", entry.objectUrl);
              }
            } catch (_) {}
          }

          const srcset = el.getAttribute("srcset");
          if (srcset) {
            el.setAttribute("srcset", await this.rewriteSrcset(srcset, baseUrl));
          }
        }

        const styledNodes = [...targetRoot.querySelectorAll("[style*='url(']")];
        for (const node of styledNodes) {
          if (this._hydratedNodes.has(node)) continue;
          this._hydratedNodes.add(node);
          const currentStyle = node.getAttribute("style");
          if (currentStyle) {
            node.setAttribute("style", await this.rewriteCssUrls(currentStyle, baseUrl));
          }
        }

        const scripts = [...targetRoot.querySelectorAll("script")];
        for (const scriptEl of scripts) {
          if (this._rewrittenScripts.has(scriptEl)) continue;
          this._rewrittenScripts.add(scriptEl);

          const src = scriptEl.getAttribute("src");
          if (src && !src.startsWith("blob:") && !src.startsWith("data:")) {
            try {
              const entry = await this.fetchAsset(this.resolveUrl(src, baseUrl));
              if (entry?.objectUrl) {
                scriptEl.setAttribute("src", entry.objectUrl);
              }
            } catch (_) {}
          } else if (scriptEl.textContent && scriptEl.textContent.trim()) {
            scriptEl.textContent = await this.rewriteScriptCode(scriptEl.textContent, baseUrl);
          }
        }

        const iframes = [...targetRoot.querySelectorAll("iframe")];
        for (const frameEl of iframes) {
          await this.rewriteIframe(frameEl, baseUrl);
        }
      } finally {
        this._hydrationDepth = Math.max(0, this._hydrationDepth - 1);
        if (this._observer && this._hydrationDepth === 0) {
          this._observer.observe(document.documentElement, { childList: true, subtree: true });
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
        this._hydrationDepth += 1;
        if (this._observer) this._observer.disconnect();
        try {
          container.innerHTML = html;
        } finally {
          this._hydrationDepth = Math.max(0, this._hydrationDepth - 1);
        }
        await this.hydrateDom(container, absPageUrl);
        if (this._observer && this._hydrationDepth === 0) {
          this._observer.observe(document.documentElement, { childList: true, subtree: true });
        }
      }

      return this.vfs.tree();
    }

    installHooks() {
      const self = this;
      this._nativeFetch = window.fetch.bind(window);

      window.fetch = async (input, init) => {
        const raw = typeof input === "string" ? input : input.url;
        if (!raw || raw.startsWith("blob:") || raw.startsWith("data:")) {
          return self._nativeFetch(input, init);
        }
        const resolved = self.resolveUrl(raw);
        if (resolved.startsWith(window.location.origin) && !resolved.includes("/__hyperdrive/")) {
          return self._nativeFetch(input, init);
        }
        const entry = await self.fetchAsset(resolved, { init });
        return self._nativeFetch(entry ? entry.objectUrl : resolved, init);
      };

      this._observer = new MutationObserver((mutations) => {
        if (self._hydrationDepth > 0 || !self.baseUrl) return;
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if (node.nodeType !== Node.ELEMENT_NODE) continue;
            if (self._hydratedNodes.has(node)) continue;
            if (node.tagName === "IFRAME") {
              self.rewriteIframe(node, self.baseUrl).catch(() => {});
            } else {
              self.hydrateDom(node, self.baseUrl).catch(() => {});
            }
          }
        }
      });

      this._observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  window.Hyperdrive = Hyperdrive;
  window.hyperdrive = new Hyperdrive();
  window.hyperdrive.installHooks();
})();
