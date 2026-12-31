/**
 * PIMS — Progressive Web App Service Worker
 * Provides instant app-shell loading and offline fallback resilience
 * (directly addressing Thesis Section 5.2.1 clinic network outage fallback)
 * without intercepting real-time Firebase WebSocket telemetry.
 */
const CACHE_NAME = "pims-pwa-v3";

const APP_SHELL_ASSETS = [
    "./",
    "./index.html",
    "./patient.html",
    "./login.html",
    "./admin.html",
    "./history.html",
    "./manifest.json",
    "./css/styles.css",
    "./js/firebase-config.js",
    "./js/pims-core.js",
    "./js/scanner.js",
    "./js/patient.js",
    "./js/login.js",
    "./js/admin.js",
    "./js/history.js",
    "./icons/pims-icon-180.png",
    "./icons/pims-icon-192.png",
    "./icons/pims-icon-512.png"
];

self.addEventListener("install", (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(APP_SHELL_ASSETS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
            )
        ).then(() => self.clients.claim())
    );
});

self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (req.method !== "GET") return;

    const url = new URL(req.url);

    // Never intercept Firebase RTDB / Auth network calls so real-time latency stays minimal
    if (
        url.hostname.includes("firebasedatabase.app") ||
        url.hostname.includes("firebaseio.com") ||
        url.hostname.includes("identitytoolkit.googleapis.com") ||
        url.hostname.includes("securetoken.googleapis.com")
    ) {
        return;
    }

    // Same-origin app files: Network-First (bypassing stale iOS HTTP cache) with offline Cache Fallback
    if (url.origin === self.location.origin) {
        event.respondWith(
            fetch(new Request(req, { cache: "no-cache" }))
                .then((res) => {
                    if (res && res.status === 200) {
                        const clone = res.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
                    }
                    return res;
                })
                .catch(() =>
                    caches.match(req, { ignoreSearch: true }).then((cached) => {
                        if (cached) return cached;
                        if (req.mode === "navigate") return caches.match("./index.html");
                        return new Response("Offline", { status: 503 });
                    })
                )
        );
        return;
    }

    // Static CDN libraries (Tailwind, Firebase SDK, jsQR, CryptoJS): Stale-While-Revalidate
    if (
        url.hostname.includes("cdn.jsdelivr.net") ||
        url.hostname.includes("cdnjs.cloudflare.com") ||
        url.hostname.includes("www.gstatic.com")
    ) {
        event.respondWith(
            caches.match(req).then((cached) => {
                const fetchPromise = fetch(req)
                    .then((res) => {
                        if (res && (res.status === 200 || res.type === "opaque")) {
                            const clone = res.clone();
                            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
                        }
                        return res;
                    })
                    .catch(() => cached);
                return cached || fetchPromise;
            })
        );
    }
});
