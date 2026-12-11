import { libcurl } from "libcurl.js/bundled";

export class HyperdriveTransport {
  constructor({
    wispUrl = "wss://wisp.mercurywork.shop/",
    wispVersion = 2,
    connections = [60, 50, 6],
  } = {}) {
    this.wispUrl = wispUrl;
    this.wispVersion = wispVersion;
    this.connections = connections;
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;
    if (typeof libcurl.set_websocket === "function") {
      libcurl.set_websocket(this.wispUrl);
    }
    if (typeof libcurl.set_connections === "function") {
      libcurl.set_connections(this.connections);
    }
    if (typeof libcurl.load_wasm === "function") {
      await libcurl.load_wasm();
    }
    this.initialized = true;
  }

  async fetch(input, init = {}) {
    await this.init();
    const url = typeof input === "string" ? input : input.url;
    return libcurl.fetch(url, {
      ...init,
      headers: {
        ...(init.headers || {}),
        "x-hyperdrive-wisp-version": String(this.wispVersion),
      },
    });
  }
}
