/**
 * PIMS — Public Mobile Crypto-Scanner Controller (index.html)
 */
(function () {
    "use strict";

    const { db } = window.PIMS_FIREBASE;
    const {
        initThemeToggle,
        parseScanPayload,
        createQrScannerConfig,
        startJsQrWatch,
        decodeQrImageFile,
        evaluateBatchRecord,
        pushAuditLog,
        getPatientUrl,
        cacheBatchSnapshot,
        getCachedBatchSnapshot,
        initPwaInstallUi,
        toast
    } = window.PIMS;

    initThemeToggle("themeToggleBtn");
    initPwaInstallUi("installAppBtn", "iosInstallModal", "closeIosInstallModal");

    let scanner = null;
    let stopJsQrWatcher = null;
    let isProcessingScan = false;

    const resetBtn = document.getElementById("resetBtn");
    const manualInput = document.getElementById("manualPayloadInput");
    const manualVerifyBtn = document.getElementById("manualVerifyBtn");
    const checkpointSelect = document.getElementById("checkpointSelect");
    const scannerStatusBar = document.getElementById("scannerStatusBar");
    const qrFileInput = document.getElementById("qrFileInput");
    const resultCard = document.getElementById("resultCard");
    const statusTitle = document.getElementById("statusTitle");
    const statusDesc = document.getElementById("statusDesc");
    const watermarkNotice = document.getElementById("scanWatermarkNotice");
    const openPatientPortalLink = document.getElementById("openPatientPortalLink");

    function setScannerStatus(message, tone) {
        if (!scannerStatusBar) return;
        const tones = {
            ready: "text-emerald-400",
            busy: "text-blue-400",
            warn: "text-amber-400",
            error: "text-rose-400"
        };
        scannerStatusBar.className = `text-xs font-medium text-center ${tones[tone] || "pims-muted"}`;
        scannerStatusBar.textContent = message;
    }

    function stopJsQr() {
        if (stopJsQrWatcher) {
            stopJsQrWatcher();
            stopJsQrWatcher = null;
        }
    }

    function startScanner() {
        stopJsQr();
        isProcessingScan = false;
        if (typeof Html5QrcodeScanner === "undefined") {
            setScannerStatus("Camera QR library failed to load. Use Manual Verification below.", "error");
            toast("Camera QR library failed to load.", "warning");
            return;
        }

        if (!window.isSecureContext) {
            setScannerStatus("⚠️ Camera blocked on insecure origin. Open via HTTPS (GitHub Pages) or localhost, or use Upload QR Image below.", "warn");
        } else {
            setScannerStatus("📷 Ready — point camera at a QR code (supports normal, inverted & mirrored).", "ready");
        }

        const readerEl = document.getElementById("reader");
        if (readerEl) readerEl.innerHTML = "";

        const handleDecoded = (decodedText) => {
            if (isProcessingScan) return;
            isProcessingScan = true;
            stopJsQr();
            evaluatePayload(decodedText, true);
        };

        try {
            scanner = new Html5QrcodeScanner("reader", createQrScannerConfig(), false);
            scanner.render(handleDecoded, () => {});
            stopJsQrWatcher = startJsQrWatch("reader", handleDecoded);
        } catch (err) {
            console.warn("Scanner init error:", err);
            setScannerStatus("Could not initialize camera: " + err.message, "error");
        }
    }

    function getSelectedCheckpoint() {
        return (checkpointSelect && checkpointSelect.value) || "UniMAP Health Centre Dispensary (Perlis)";
    }

    function evaluatePayload(decodedText, fromCamera) {
        if (fromCamera && scanner) {
            const activeScanner = scanner;
            scanner = null;
            activeScanner.clear().catch(() => {});
            resetBtn.classList.remove("hidden");
        }

        const parsed = parseScanPayload(decodedText);
        if (!parsed.batchId) {
            isProcessingScan = false;
            setScannerStatus("⚠️ QR detected, but no valid Batch ID was found inside.", "warn");
            toast("Invalid QR payload: " + String(decodedText).slice(0, 60), "warning");
            return;
        }

        setScannerStatus(`⚡ Decoded "${parsed.batchId}" — verifying against Firebase...`, "busy");
        toast(`QR Detected: ${parsed.batchId}`, "info");

        const startTs = performance.now();

        const renderScanData = (data, elapsedMs, fromOfflineCache, cachedAtIso) => {
            const result = evaluateBatchRecord(parsed.batchId, data, parsed.sig);

            resultCard.classList.remove("hidden");

            const cardStyles = {
                AUTHORIZED: {
                    title: fromOfflineCache ? "✓ Verified (Offline Cache)" : "✓ Crypto-Verified & Authentic",
                    desc: fromOfflineCache
                        ? `Offline fallback snapshot (cached ${new Date(cachedAtIso).toLocaleString()}). Reconnect for live recall sync.`
                        : `Verified against Firebase RTDB in ${elapsedMs} ms. Batch is authorized and unexpired.`,
                    cls: "w-full max-w-md mt-5 p-5 rounded-xl border bg-emerald-950/45 border-emerald-500 text-emerald-100"
                },
                RECALLED: {
                    title: "🚨 CRITICAL: BATCH RECALLED",
                    desc: `Intercepted in ${elapsedMs} ms. Active safety recall — do not dispense or consume.`,
                    cls: "w-full max-w-md mt-5 p-5 rounded-xl border bg-rose-950/75 border-rose-500 text-rose-100"
                },
                TAMPERED: {
                    title: "⚠️ FRAUD / TAMPER DETECTED",
                    desc: result.signatureMismatch
                        ? `Cryptographic SHA-256 signature mismatch detected (${elapsedMs} ms).`
                        : `Batch is flagged TAMPERED in the safety registry (${elapsedMs} ms).`,
                    cls: "w-full max-w-md mt-5 p-5 rounded-xl border bg-amber-950/70 border-amber-500 text-amber-100 pims-pulse-amber"
                },
                EXPIRED: {
                    title: "✕ EXPIRED: UNSAFE FOR USE",
                    desc: `Expiration date (${result.expiryStr}) has passed (${elapsedMs} ms).`,
                    cls: "w-full max-w-md mt-5 p-5 rounded-xl border bg-amber-950/60 border-amber-600 text-amber-100"
                },
                UNKNOWN: {
                    title: "⚠ Warning: Unknown / Unregistered Batch",
                    desc: `No matching batch record found in cloud registry (${elapsedMs} ms).`,
                    cls: "w-full max-w-md mt-5 p-5 rounded-xl border bg-rose-950/55 border-rose-500 text-rose-100"
                }
            };

            const cfg = cardStyles[result.outcome] || cardStyles.UNKNOWN;
            statusTitle.textContent = cfg.title;
            statusDesc.textContent = cfg.desc;
            resultCard.className = cfg.cls;

            document.getElementById("resBatch").textContent = parsed.batchId;
            document.getElementById("resName").textContent = data ? (data.productName || "N/A") : "NOT FOUND IN REGISTRY";
            document.getElementById("resGtin").textContent = data ? (data.gtinCode || "N/A") : "UNKNOWN";
            document.getElementById("resSupplier").textContent = data ? (data.supplierName || "N/A") : "N/A";

            if (result.expiryInfo.isValid) {
                const days = result.expiryInfo.daysRemaining;
                const suffix = days < 0 ? ` (Expired ${Math.abs(days)}d ago)` : ` (${days}d remaining)`;
                document.getElementById("resExpiry").textContent = `${result.expiryStr}${suffix}`;
            } else {
                document.getElementById("resExpiry").textContent = result.expiryStr;
            }

            document.getElementById("resDigest").textContent = result.computedSignature
                ? `${result.computedSignature.slice(0, 12)}...${result.computedSignature.slice(-6)}`
                : "—";

            if (watermarkNotice) {
                const showWm = Boolean(data && data.isAltered);
                watermarkNotice.classList.toggle("hidden", !showWm);
                if (showWm) {
                    watermarkNotice.textContent = `⚠️ Audit Watermark: Logistics fields altered ×${data.alterationCount || 1} by ${data.lastAlteredBy || "Admin"}.`;
                }
            }

            if (openPatientPortalLink) {
                if (data) {
                    openPatientPortalLink.href = getPatientUrl(parsed.batchId, parsed.sig || data.cryptoSignature || "");
                    openPatientPortalLink.classList.remove("hidden");
                } else {
                    openPatientPortalLink.classList.add("hidden");
                }
            }

            setScannerStatus(
                fromOfflineCache
                    ? `📶 Offline cache used for ${parsed.batchId}`
                    : `✓ Completed verification for ${parsed.batchId} (${elapsedMs} ms)`,
                fromOfflineCache ? "warn" : "ready"
            );
            resultCard.scrollIntoView({ behavior: "smooth", block: "nearest" });

            if (!fromOfflineCache) {
                pushAuditLog(db, {
                    scannedBatch: parsed.batchId,
                    medicationName: data ? (data.productName || "") : "",
                    verificationStatus: result.logStatus,
                    checkpointLocation: getSelectedCheckpoint()
                });
            }
        };

        if (!navigator.onLine) {
            const cached = getCachedBatchSnapshot(parsed.batchId);
            if (cached && cached.data) {
                renderScanData(cached.data, 0, true, cached.cachedAt);
                return;
            }
        }

        db.ref("products/" + parsed.batchId).once("value").then((snapshot) => {
            const elapsedMs = Math.round(performance.now() - startTs);
            const data = snapshot.val();
            if (data) cacheBatchSnapshot(parsed.batchId, data);
            renderScanData(data, elapsedMs, false, null);
        }).catch((err) => {
            const cached = getCachedBatchSnapshot(parsed.batchId);
            if (cached && cached.data) {
                renderScanData(cached.data, 0, true, cached.cachedAt);
                toast("Network unreachable — showing cached snapshot.", "warning");
                return;
            }
            isProcessingScan = false;
            setScannerStatus("Cloud network error: " + err.message, "error");
            toast("Cloud tracking network error: " + err.message, "error");
        });
    }

    // Upload QR PNG/JPG Image fallback (supports normal, inverted & dark-mode images)
    if (qrFileInput) {
        qrFileInput.addEventListener("change", (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            setScannerStatus("🖼️ Decoding uploaded QR image...", "busy");
            decodeQrImageFile(file)
                .then((decodedText) => {
                    evaluatePayload(decodedText, false);
                })
                .catch(() => {
                    if (typeof Html5Qrcode === "undefined") {
                        setScannerStatus("⚠️ Could not find a readable QR code in that image.", "warn");
                        toast("No readable QR code found in image.", "warning");
                        return;
                    }
                    const fileScanner = new Html5Qrcode("qrFileDecodeHost");
                    fileScanner.scanFile(file, false)
                        .then((decodedText) => {
                            fileScanner.clear();
                            evaluatePayload(decodedText, false);
                        })
                        .catch(() => {
                            try { fileScanner.clear(); } catch (_) {}
                            setScannerStatus("⚠️ Could not find a readable QR code in that image.", "warn");
                            toast("No readable QR code found in image. Try a clearer crop.", "warning");
                        });
                })
                .finally(() => {
                    qrFileInput.value = "";
                });
        });
    }

    manualVerifyBtn.addEventListener("click", () => {
        const val = manualInput.value.trim();
        if (!val) {
            toast("Enter a Batch ID or payload first.", "warning");
            return;
        }
        evaluatePayload(val, false);
    });

    manualInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            manualVerifyBtn.click();
        }
    });

    document.querySelectorAll("[data-sample]").forEach((btn) => {
        btn.addEventListener("click", () => {
            manualInput.value = btn.dataset.sample;
            evaluatePayload(btn.dataset.sample, false);
        });
    });

    resetBtn.addEventListener("click", () => {
        resetBtn.classList.add("hidden");
        resultCard.classList.add("hidden");
        startScanner();
    });

    startScanner();
})();
