import { HyperdriveTransport } from "./wisp-client.js";
import { fromMirroredPath, rewriteCssUrls, rewriteHtmlAssets } from "./path-mirror.js";

const CACHE_NAME = "hyperdrive-v1";
const transport = new HyperdriveTransport({
  wispUrl: "wss://wisp.mercurywork.shop/",
  wispVersion: 2,
});

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith("/hyperdrive/fs/")) return;

  event.respondWith(handleMirroredRequest(event.request));
});

async function handleMirroredRequest(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  const targetUrl = fromMirroredPath(request.url);
  if (!targetUrl) {
    return new Response("Invalid Hyperdrive mirrored path", { status: 400 });
  }

  const upstream = await transport.fetch(targetUrl, {
    method: request.method,
  });

  const contentType = upstream.headers.get("content-type") || "";
  const headers = new Headers(upstream.headers);
  headers.delete("content-security-policy");
  headers.delete("x-frame-options");

  let body;
  if (contentType.includes("text/css")) {
    const css = await upstream.text();
    body = rewriteCssUrls(css, targetUrl);
  } else if (contentType.includes("text/html")) {
    const html = await upstream.text();
    body = rewriteHtmlAssets(html, targetUrl);
  } else {
    body = await upstream.arrayBuffer();
  }

  const response = new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });

  if (request.method === "GET" && upstream.ok) {
    await cache.put(request, response.clone());
  }

  return response;
}
