/**
 * PIMS — Core Shared Utilities
 * Cryptographic SHA-256 signing, payload parsing, expiry checks,
 * theme management, status classification, CSV export, and toast UI.
 */
(function (global) {
    "use strict";

    const SYSTEM_SECRET_SALT = "UniMAP_FYP_Secret_2026";
    const THEME_STORAGE_KEY = "pims_theme";
    const GATEWAY_STORAGE_KEY = "pims_public_gateway_url";
    const DEFAULT_PUBLIC_GATEWAY_URL = "https://hasani6606.github.io/pims-tracker";

    function sanitizeKey(rawId) {
        return String(rawId || "").trim().replace(/[.#$\[\]/]/g, "_");
    }

    function getExpiryString(record) {
        if (!record) return "N/A";
        return record.expiryDate || record.expiryTimestamp || "N/A";
    }

    /**
     * Deterministic SHA-256 signature matching existing Firebase records and printed QR labels.
     */
    function computeSignature(batchId, productName, gtinCode, expiryStr) {
        if (typeof CryptoJS === "undefined") {
            console.error("CryptoJS is not loaded.");
            return "";
        }
        const payload = `${batchId}${productName}${gtinCode}${expiryStr}${SYSTEM_SECRET_SALT}`;
        return CryptoJS.SHA256(payload).toString();
    }

    /**
     * Parse raw QR text, deep link URL (http/https/file/relative with ?batch=, ?token=, or ?id=),
     * or direct "BATCH|SHA256" / "BATCH" payloads.
     */
    function parseScanPayload(rawText) {
        const trimmed = String(rawText || "").trim();
        let extracted = trimmed;

        if (trimmed.includes("?")) {
            try {
                const urlObj = new URL(trimmed, "https://pims.local/");
                const param =
                    urlObj.searchParams.get("batch") ||
                    urlObj.searchParams.get("token") ||
                    urlObj.searchParams.get("id");
                if (param) {
                    try {
                        extracted = decodeURIComponent(param);
                    } catch (_) {
                        extracted = param;
                    }
                }
            } catch (_) {
                // Fallback query extraction if URL constructor fails
                const match = trimmed.match(/[?&](?:batch|token|id)=([^&#]+)/i);
                if (match && match[1]) {
                    try {
                        extracted = decodeURIComponent(match[1]);
                    } catch (_) {
                        extracted = match[1];
                    }
                }
            }
        }

        if (extracted.includes("|")) {
            const pipeIndex = extracted.indexOf("|");
            return {
                batchId: sanitizeKey(extracted.slice(0, pipeIndex)),
                sig: extracted.slice(pipeIndex + 1).trim()
            };
        }

        return {
            batchId: sanitizeKey(extracted),
            sig: ""
        };
    }

    /**
     * Optimized Html5QrcodeScanner configuration for dense SHA-256 QR codes
     * across both laptop webcams and smartphone cameras.
     */
    function createQrScannerConfig() {
        const cfg = {
            fps: 15,
            qrbox: function (viewfinderWidth, viewfinderHeight) {
                const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
                const size = Math.max(160, Math.min(320, Math.floor(minEdge * 0.8)));
                return { width: size, height: size };
            },
            rememberLastUsedCamera: true,
            disableFlip: false,
            experimentalFeatures: {
                useBarCodeDetectorIfSupported: true
            }
        };

        if (typeof Html5QrcodeSupportedFormats !== "undefined") {
            cfg.formatsToSupport = [Html5QrcodeSupportedFormats.QR_CODE];
        }
        return cfg;
    }

    /**
     * Sidecar jsQR video-frame watcher for Html5QrcodeScanner.
     * Handles inverted (white-on-black) QR codes, Brave browser (no BarcodeDetector),
     * zero-quiet-zone dark-mode screens, and horizontally mirrored webcams.
     */
    function startJsQrWatch(containerId, onDecoded) {
        if (typeof jsQR === "undefined") {
            return function () {};
        }

        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        let stopped = false;
        let tick = 0;

        const timer = setInterval(() => {
            if (stopped) return;
            const container = document.getElementById(containerId);
            if (!container) return;
            const video = container.querySelector("video");
            if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

            // Cap decode resolution to 960px wide for fast, sharp frame analysis
            const maxDim = 960;
            const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
            const w = Math.max(1, Math.round(video.videoWidth * scale));
            const h = Math.max(1, Math.round(video.videoHeight * scale));

            if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w;
                canvas.height = h;
            }

            try {
                // Pass 1: Normal orientation (both black-on-white & inverted white-on-black)
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.drawImage(video, 0, 0, w, h);
                let imgData = ctx.getImageData(0, 0, w, h);
                let decoded = jsQR(imgData.data, w, h, { inversionAttempts: "attemptBoth" });

                // Pass 2 (alternating ticks): Horizontally flipped for mirrored webcams
                if ((!decoded || !decoded.data) && tick % 2 === 1) {
                    ctx.setTransform(-1, 0, 0, 1, w, 0);
                    ctx.drawImage(video, 0, 0, w, h);
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    imgData = ctx.getImageData(0, 0, w, h);
                    decoded = jsQR(imgData.data, w, h, { inversionAttempts: "attemptBoth" });
                }

                tick++;

                if (decoded && decoded.data) {
                    stopped = true;
                    clearInterval(timer);
                    onDecoded(decoded.data);
                }
            } catch (_) {
                // Ignore transient frame read errors
            }
        }, 140);

        return function stop() {
            stopped = true;
            clearInterval(timer);
        };
    }

    /**
     * Decode an uploaded QR image file using jsQR with white quiet-zone padding,
     * normal + inverted polarity, and horizontal-flip fallback.
     */
    function decodeQrImageFile(file) {
        return new Promise((resolve, reject) => {
            if (typeof jsQR === "undefined") {
                return reject(new Error("jsQR library not loaded"));
            }
            const reader = new FileReader();
            reader.onerror = () => reject(new Error("Could not read image file"));
            reader.onload = () => {
                const img = new Image();
                img.onerror = () => reject(new Error("Invalid image file"));
                img.onload = () => {
                    const sizes = [1200, 720, 480];
                    const canvas = document.createElement("canvas");
                    const ctx = canvas.getContext("2d", { willReadFrequently: true });

                    for (const maxDim of sizes) {
                        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                        const iw = Math.max(1, Math.round(img.width * scale));
                        const ih = Math.max(1, Math.round(img.height * scale));
                        const pad = 32;
                        canvas.width = iw + pad * 2;
                        canvas.height = ih + pad * 2;

                        // Normal + white quiet zone
                        ctx.setTransform(1, 0, 0, 1, 0, 0);
                        ctx.fillStyle = "#ffffff";
                        ctx.fillRect(0, 0, canvas.width, canvas.height);
                        ctx.drawImage(img, pad, pad, iw, ih);

                        let data = ctx.getImageData(0, 0, canvas.width, canvas.height);
                        let code = jsQR(data.data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
                        if (code && code.data) return resolve(code.data);

                        // Horizontally flipped fallback
                        ctx.fillStyle = "#ffffff";
                        ctx.fillRect(0, 0, canvas.width, canvas.height);
                        ctx.setTransform(-1, 0, 0, 1, canvas.width, 0);
                        ctx.drawImage(img, pad, pad, iw, ih);
                        ctx.setTransform(1, 0, 0, 1, 0, 0);

                        data = ctx.getImageData(0, 0, canvas.width, canvas.height);
                        code = jsQR(data.data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
                        if (code && code.data) return resolve(code.data);
                    }

                    reject(new Error("No readable QR code found in image"));
                };
                img.src = reader.result;
            };
            reader.readAsDataURL(file);
        });
    }

    /**
     * Evaluate expiration date relative to today (local midnight).
     */
    function evaluateExpiry(expiryStr) {
        if (!expiryStr || expiryStr === "N/A") {
            return { isValid: false, isExpired: false, isExpiringSoon: false, daysRemaining: null };
        }
        const parts = String(expiryStr).split("-").map(Number);
        let expDate;
        if (parts.length === 3 && !parts.some(Number.isNaN)) {
            expDate = new Date(parts[0], parts[1] - 1, parts[2]);
        } else {
            expDate = new Date(expiryStr);
        }
        if (Number.isNaN(expDate.getTime())) {
            return { isValid: false, isExpired: false, isExpiringSoon: false, daysRemaining: null };
        }
        expDate.setHours(0, 0, 0, 0);

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const diffDays = Math.round((expDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
        return {
            isValid: true,
            isExpired: diffDays < 0,
            isExpiringSoon: diffDays >= 0 && diffDays <= 30,
            daysRemaining: diffDays
        };
    }

    /**
     * Evaluate complete cryptographic & safety verification outcome for a scanned batch.
     */
    function evaluateBatchRecord(batchId, data, qrEmbeddedSignature) {
        if (!data) {
            return {
                outcome: "UNKNOWN",
                logStatus: "UNKNOWN_PRODUCT_WARNING",
                expiryStr: "N/A",
                expiryInfo: evaluateExpiry("N/A"),
                computedSignature: "",
                signatureMismatch: false
            };
        }

        const expiryStr = getExpiryString(data);
        const expiryInfo = evaluateExpiry(expiryStr);
        const computedSignature = computeSignature(
            batchId,
            data.productName || "",
            data.gtinCode || "",
            expiryStr
        );
        const signatureMismatch = Boolean(qrEmbeddedSignature) && (qrEmbeddedSignature !== computedSignature);
        const status = String(data.safetyStatus || "AUTHORIZED").toUpperCase();

        if (signatureMismatch || status === "TAMPERED") {
            return {
                outcome: "TAMPERED",
                logStatus: "CRITICAL_FRAUD_ALERT",
                expiryStr,
                expiryInfo,
                computedSignature,
                signatureMismatch
            };
        }

        if (status === "RECALLED") {
            return {
                outcome: "RECALLED",
                logStatus: "BLOCKED_RECALLED_BATCH",
                expiryStr,
                expiryInfo,
                computedSignature,
                signatureMismatch
            };
        }

        if (expiryInfo.isExpired) {
            return {
                outcome: "EXPIRED",
                logStatus: "BLOCKED_EXPIRED_BATCH",
                expiryStr,
                expiryInfo,
                computedSignature,
                signatureMismatch
            };
        }

        return {
            outcome: "AUTHORIZED",
            logStatus: "SUCCESSFUL_AUTHENTICATION",
            expiryStr,
            expiryInfo,
            computedSignature,
            signatureMismatch
        };
    }

    /**
     * Classify audit log statuses consistently across admin.html and history.html.
     */
    function classifyAuditStatus(dbStatus) {
        const upper = String(dbStatus || "UNKNOWN").toUpperCase();

        if (
            upper.includes("SUCCESS") ||
            upper.includes("AUTHENTIC") ||
            upper.includes("PATIENT_CONSUMER_PORTAL_SCAN")
        ) {
            const isPatient = upper.includes("PATIENT");
            return {
                bucket: "success",
                badgeClass: "bg-emerald-950 text-emerald-300 border border-emerald-700/70",
                label: isPatient ? "✓ Authentic (Patient)" : "✓ Authentic"
            };
        }

        if (upper.includes("REAUTH_FAILED") || upper.includes("UNAUTHORIZED_ATTEMPT")) {
            return {
                bucket: "fraud",
                badgeClass: "bg-rose-950 text-rose-300 border border-rose-500 font-bold",
                label: "🚨 UNAUTHORIZED ATTEMPT"
            };
        }

        if (upper.includes("FRAUD") || upper.includes("TAMPER")) {
            return {
                bucket: "fraud",
                badgeClass: "bg-amber-950 text-amber-300 border border-amber-600/80 font-bold",
                label: "🚨 FRAUD / TAMPERED"
            };
        }

        if (upper.includes("RECALL") || upper.includes("EXPIRED") || upper.includes("BLOCKED")) {
            return {
                bucket: "blocked",
                badgeClass: "bg-rose-950 text-rose-300 border border-rose-700/80",
                label: upper.includes("EXPIRED") ? "⚠ EXPIRED BLOCKED" : "⚠ RECALLED BLOCKED"
            };
        }

        if (upper.includes("DISPENSED")) {
            return {
                bucket: "admin",
                badgeClass: "bg-teal-950 text-teal-300 border border-teal-700/80 font-semibold",
                label: "💊 DISPENSED (FEFO)"
            };
        }

        if (upper.includes("RESTOCKED")) {
            return {
                bucket: "admin",
                badgeClass: "bg-indigo-950 text-indigo-300 border border-indigo-700/80 font-semibold",
                label: "📦 RESTOCKED"
            };
        }

        if (upper.includes("DELETED")) {
            return {
                bucket: "admin",
                badgeClass: "bg-slate-800 text-slate-300 border border-slate-600",
                label: "🗑️ DELETED BY ADMIN"
            };
        }

        if (upper.includes("STATUS_")) {
            return {
                bucket: "admin",
                badgeClass: "bg-blue-950 text-blue-300 border border-blue-700/70",
                label: `🛡️ ${upper.replace(/_/g, " ")}`
            };
        }

        if (upper.includes("UNKNOWN")) {
            return {
                bucket: "fraud",
                badgeClass: "bg-rose-950/80 text-rose-300 border border-rose-700/70",
                label: "⚠ UNKNOWN BATCH"
            };
        }

        return {
            bucket: "other",
            badgeClass: "bg-slate-800 text-slate-300 border border-slate-700",
            label: dbStatus || "UNKNOWN"
        };
    }

    /**
     * Badge styling for the 3 safetyStatus enum values (Thesis Table 4.2).
     */
    function getSafetyStatusBadge(status) {
        const s = String(status || "AUTHORIZED").toUpperCase();
        if (s === "RECALLED") {
            return {
                status: "RECALLED",
                className: "bg-rose-950 text-rose-300 border border-rose-700 font-bold"
            };
        }
        if (s === "TAMPERED") {
            return {
                status: "TAMPERED",
                className: "bg-amber-950 text-amber-300 border border-amber-500 font-bold pims-pulse-amber"
            };
        }
        return {
            status: "AUTHORIZED",
            className: "bg-emerald-950 text-emerald-300 border border-emerald-700 font-semibold"
        };
    }

    /**
     * Build patient verification URL, supporting custom Public Gateway Base URL
     * when running admin.html locally (e.g., VS Code Live Server -> GitHub Pages).
     */
    function isLocalEnvironment() {
        const host = window.location.hostname;
        return (
            window.location.protocol === "file:" ||
            host === "localhost" ||
            host === "127.0.0.1" ||
            host === ""
        );
    }

    function getSavedGatewayBaseUrl() {
        const saved = (localStorage.getItem(GATEWAY_STORAGE_KEY) || "").trim();
        if (saved) return saved;
        // Automatically use GitHub Pages when running admin.html locally so phones can scan QR codes
        return isLocalEnvironment() ? DEFAULT_PUBLIC_GATEWAY_URL : "";
    }

    function saveGatewayBaseUrl(url) {
        const cleaned = String(url || "").trim().replace(/\/+$/, "");
        if (!cleaned) {
            localStorage.removeItem(GATEWAY_STORAGE_KEY);
            return isLocalEnvironment() ? DEFAULT_PUBLIC_GATEWAY_URL : "";
        }
        localStorage.setItem(GATEWAY_STORAGE_KEY, cleaned);
        return cleaned;
    }

    function getPatientUrl(batchId, sig) {
        const token = sig ? `${batchId}|${sig}` : batchId;
        const customBase = getSavedGatewayBaseUrl();

        if (customBase) {
            const baseUrl = customBase.endsWith("patient.html")
                ? customBase
                : `${customBase}/patient.html`;
            return `${baseUrl}?batch=${encodeURIComponent(token)}`;
        }

        const dirPath = window.location.pathname.replace(/[^/]*$/, "");
        const origin = window.location.origin && window.location.origin !== "null"
            ? window.location.origin
            : "";
        return `${origin}${dirPath}patient.html?batch=${encodeURIComponent(token)}`;
    }

    /**
     * Theme persistence & toggle binding.
     */
    function applyTheme(theme) {
        const next = theme === "light" ? "light" : "dark";
        document.documentElement.setAttribute("data-theme", next);
        const icon = document.getElementById("themeIcon");
        if (icon) icon.textContent = next === "dark" ? "☀️" : "🌙";
        localStorage.setItem(THEME_STORAGE_KEY, next);
    }

    function initThemeToggle(buttonId) {
        applyTheme(localStorage.getItem(THEME_STORAGE_KEY) || "dark");
        const btn = document.getElementById(buttonId || "themeToggleBtn");
        if (btn) {
            btn.addEventListener("click", () => {
                const current = document.documentElement.getAttribute("data-theme");
                applyTheme(current === "dark" ? "light" : "dark");
            });
        }
    }

    /**
     * Non-blocking toast notification helper.
     */
    function toast(message, type) {
        let container = document.getElementById("pimsToastContainer");
        if (!container) {
            container = document.createElement("div");
            container.id = "pimsToastContainer";
            document.body.appendChild(container);
        }

        const styles = {
            success: "bg-emerald-950/95 border-emerald-500/70 text-emerald-100",
            error: "bg-rose-950/95 border-rose-500/70 text-rose-100",
            warning: "bg-amber-950/95 border-amber-500/70 text-amber-100",
            info: "bg-slate-900/95 border-blue-500/70 text-slate-100"
        };

        const el = document.createElement("div");
        el.className = `pims-toast ${styles[type] || styles.info}`;
        el.textContent = message;
        container.appendChild(el);

        setTimeout(() => {
            el.style.opacity = "0";
            el.style.transition = "opacity 0.25s ease";
            setTimeout(() => el.remove(), 260);
        }, 3600);
    }

    /**
     * CSV download helper.
     */
    function downloadCsv(filename, headers, rows) {
        if (!rows || !rows.length) {
            toast("No records available to export.", "warning");
            return;
        }
        const csvLines = [headers, ...rows].map((row) =>
            row.map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(",")
        );
        const blob = new Blob([csvLines.join("\n")], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
        toast(`Exported ${rows.length} rows to ${filename}`, "success");
    }

    /**
     * Push a structured scan / audit event to Firebase scan_logs.
     */
    function pushAuditLog(db, payload) {
        return db.ref("scan_logs").push({
            scannedBatch: payload.scannedBatch || "UNKNOWN",
            medicationName: payload.medicationName || "",
            verificationStatus: payload.verificationStatus || "UNKNOWN",
            checkpointLocation: payload.checkpointLocation || "PIMS Terminal",
            eventTime: new Date().toISOString(),
            clientDevice: navigator.userAgent,
            ...(payload.extra || {})
        }).catch((err) => {
            console.warn("Audit log write skipped:", err.message);
        });
    }

    /**
     * Guard against browser Back-Forward Cache showing protected pages after sign-out.
     */
    function enableBfcacheReload() {
        window.addEventListener("pageshow", (event) => {
            const navEntries = performance.getEntriesByType ? performance.getEntriesByType("navigation") : [];
            const isBackForward = navEntries.length > 0 && navEntries[0].type === "back_forward";
            if (event.persisted || isBackForward) {
                window.location.reload();
            }
        });
    }

    /**
     * Register PWA Service Worker (works on HTTPS / GitHub Pages and localhost)
     * and auto-check for fresh updates whenever an iPhone PWA resumes.
     */
    function registerServiceWorker() {
        if ("serviceWorker" in navigator && window.isSecureContext) {
            let reloadedForSw = false;
            navigator.serviceWorker.addEventListener("controllerchange", () => {
                if (reloadedForSw) return;
                reloadedForSw = true;
                window.location.reload();
            });

            window.addEventListener("load", () => {
                navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" })
                    .then((reg) => {
                        reg.update().catch(() => {});
                        document.addEventListener("visibilitychange", () => {
                            if (document.visibilityState === "visible") {
                                reg.update().catch(() => {});
                            }
                        });
                    })
                    .catch((err) => {
                        console.warn("SW registration skipped:", err.message);
                    });
            });
        }
    }

    /**
     * Local offline batch snapshot cache (Thesis Section 5.2.1 offline fallback).
     */
    function cacheBatchSnapshot(batchId, data) {
        if (!batchId || !data) return;
        try {
            localStorage.setItem(
                "pims_offline_batch_" + batchId,
                JSON.stringify({ data, cachedAt: new Date().toISOString() })
            );
        } catch (_) {
            // Ignore storage quota errors
        }
    }

    function getCachedBatchSnapshot(batchId) {
        if (!batchId) return null;
        try {
            const raw = localStorage.getItem("pims_offline_batch_" + batchId);
            return raw ? JSON.parse(raw) : null;
        } catch (_) {
            return null;
        }
    }

    /**
     * Smart PWA Install UI for both iPhone (iOS Safari Add to Home Screen)
     * and Android / Desktop Chrome / Brave / Edge (native beforeinstallprompt).
     */
    function initPwaInstallUi(buttonId, iosModalId, iosCloseBtnId) {
        const btn = document.getElementById(buttonId || "installAppBtn");
        const iosModal = document.getElementById(iosModalId || "iosInstallModal");
        const iosClose = document.getElementById(iosCloseBtnId || "closeIosInstallModal");
        if (!btn) return;

        const isStandalone =
            window.matchMedia("(display-mode: standalone)").matches ||
            window.navigator.standalone === true;
        if (isStandalone) {
            btn.classList.add("hidden");
            return;
        }

        const ua = navigator.userAgent || "";
        const isIos = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
        let deferredPrompt = null;

        if (isIos) {
            btn.textContent = "📲 Install on iPhone";
            btn.classList.remove("hidden");
        }

        window.addEventListener("beforeinstallprompt", (e) => {
            e.preventDefault();
            deferredPrompt = e;
            btn.textContent = "📲 Install App";
            btn.classList.remove("hidden");
        });

        window.addEventListener("appinstalled", () => {
            deferredPrompt = null;
            btn.classList.add("hidden");
            toast("PIMS Mobile App installed!", "success");
        });

        btn.addEventListener("click", () => {
            if (deferredPrompt) {
                deferredPrompt.prompt();
                deferredPrompt.userChoice.finally(() => {
                    deferredPrompt = null;
                });
            } else if (iosModal) {
                iosModal.classList.remove("hidden");
            } else {
                toast("Tap Share → Add to Home Screen in Safari to install PIMS.", "info");
            }
        });

        if (iosClose && iosModal) {
            iosClose.addEventListener("click", () => iosModal.classList.add("hidden"));
            iosModal.addEventListener("click", (e) => {
                if (e.target === iosModal) iosModal.classList.add("hidden");
            });
        }
    }

    // Automatically register Service Worker on every PIMS page
    registerServiceWorker();

    global.PIMS = {
        SYSTEM_SECRET_SALT,
        sanitizeKey,
        getExpiryString,
        computeSignature,
        parseScanPayload,
        createQrScannerConfig,
        startJsQrWatch,
        decodeQrImageFile,
        evaluateExpiry,
        evaluateBatchRecord,
        classifyAuditStatus,
        getSafetyStatusBadge,
        DEFAULT_PUBLIC_GATEWAY_URL,
        isLocalEnvironment,
        getSavedGatewayBaseUrl,
        saveGatewayBaseUrl,
        getPatientUrl,
        applyTheme,
        initThemeToggle,
        toast,
        downloadCsv,
        pushAuditLog,
        enableBfcacheReload,
        registerServiceWorker,
        cacheBatchSnapshot,
        getCachedBatchSnapshot,
        initPwaInstallUi
    };
})(window);
