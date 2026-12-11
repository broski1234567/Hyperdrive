async ensureLibcurlReady() {
  if (this._libcurlReadyPromise) {
    return this._libcurlReadyPromise;
  }

  this._libcurlReadyPromise = (async () => {
    const waitForReadyFlag = () =>
      new Promise((resolve, reject) => {
        if (window.libcurl && window.libcurl.ready) {
          resolve();
          return;
        }

        const onReady = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          cleanup();
          reject(new Error("libcurl runtime aborted"));
        };
        const cleanup = () => {
          window.removeEventListener("libcurl_load", onReady);
          window.removeEventListener("libcurl_abort", onAbort);
          if (window.libcurl && window.libcurl.events) {
            window.libcurl.events.removeEventListener("libcurl_load", onReady);
            window.libcurl.events.removeEventListener("libcurl_abort", onAbort);
          }
          clearInterval(poll);
          clearTimeout(timeout);
        };

        window.addEventListener("libcurl_load", onReady, { once: true });
        window.addEventListener("libcurl_abort", onAbort, { once: true });
        if (window.libcurl && window.libcurl.events) {
          window.libcurl.events.addEventListener("libcurl_load", onReady, { once: true });
          window.libcurl.events.addEventListener("libcurl_abort", onAbort, { once: true });
        }

        const poll = setInterval(() => {
          if (window.libcurl && window.libcurl.ready) {
            cleanup();
            resolve();
          }
        }, 50);

        const timeout = setTimeout(() => {
          cleanup();
          if (window.libcurl) {
            resolve();
          } else {
            reject(new Error("Timed out waiting for window.libcurl to load"));
          }
        }, 5000);
      });

    await waitForReadyFlag();

    if (window.libcurl && typeof window.libcurl.load_wasm === "function") {
      await window.libcurl.load_wasm();
    }

    if (window.libcurl && typeof window.libcurl.set_websocket === "function") {
      window.libcurl.set_websocket(this.wispUrl);
    }

    this.ready = true;
  })().catch((err) => {
    this._libcurlReadyPromise = null;
    throw new Error(this.formatError(err));
  });

  return this._libcurlReadyPromise;
}
