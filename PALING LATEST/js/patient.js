/**
 * PIMS — Real-Time Patient Medicine Verification Gateway (patient.html)
 * Uses persistent Firebase WebSocket (.on("value")) for sub-second recall interception.
 */
(function () {
    "use strict";

    const { db } = window.PIMS_FIREBASE;
    const {
        initThemeToggle,
        parseScanPayload,
        evaluateBatchRecord,
        pushAuditLog,
        cacheBatchSnapshot,
        getCachedBatchSnapshot,
        initPwaInstallUi,
        toast
    } = window.PIMS;

    initThemeToggle("themeToggleBtn");
    initPwaInstallUi("installAppBtn", "iosInstallModal", "closeIosInstallModal");

    let activeRef = null;
    let activeCallback = null;
    let offlineFallbackTimer = null;
    let lastLoggedOutcome = null;

    const loadingState = document.getElementById("loadingState");
    const lookupState = document.getElementById("lookupState");
    const contentState = document.getElementById("contentState");
    const mainCard = document.getElementById("mainCard");
    const liveSyncBadge = document.getElementById("liveSyncBadge");
    const syncLatencyText = document.getElementById("syncLatencyText");
    const offlineBanner = document.getElementById("offlineCacheBanner");
    const watermarkBadgeCard = document.getElementById("watermarkBadgeCard");
    const watermarkDetailText = document.getElementById("watermarkDetailText");

    function setOfflineBanner(visible, cachedAtIso) {
        if (!offlineBanner) return;
        offlineBanner.classList.toggle("hidden", !visible);
        if (visible) {
            const stamp = cachedAtIso ? new Date(cachedAtIso).toLocaleString() : "earlier";
            offlineBanner.textContent = `📶 Offline Fallback Mode: Displaying cached snapshot from ${stamp}. Reconnect for live recall sync.`;
        }
    }

    const manualLookupForm = document.getElementById("manualLookupForm");
    const manualBatchInput = document.getElementById("manualBatchInput");

    // Monitor live Firebase WebSocket connection state
    db.ref(".info/connected").on("value", (snap) => {
        if (!liveSyncBadge) return;
        const connected = snap.val() === true;
        liveSyncBadge.innerHTML = connected
            ? '<span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse inline-block"></span><span>Live WebSocket Connected</span>'
            : '<span class="w-2 h-2 rounded-full bg-amber-400 inline-block"></span><span>Reconnecting...</span>';
    });

    function showLookupState() {
        loadingState.classList.add("hidden");
        contentState.classList.add("hidden");
        lookupState.classList.remove("hidden");
        mainCard.className = "w-full max-w-md pims-card rounded-2xl shadow-xl border p-6 text-center transition-all duration-300";
    }

    function showLoadingState() {
        lookupState.classList.add("hidden");
        contentState.classList.add("hidden");
        loadingState.classList.remove("hidden");
    }

    function revealContent() {
        loadingState.classList.add("hidden");
        lookupState.classList.add("hidden");
        contentState.classList.remove("hidden");
    }

    function toggleWatermark(data) {
        if (!watermarkBadgeCard) return;
        const isAltered = Boolean(data && data.isAltered);
        watermarkBadgeCard.classList.toggle("hidden", !isAltered);
        if (isAltered && watermarkDetailText) {
            const count = data.alterationCount || 1;
            const by = data.lastAlteredBy || "Authenticated Admin";
            const at = data.lastAlteredTimestamp ? new Date(data.lastAlteredTimestamp).toLocaleString() : "Recorded";
            watermarkDetailText.textContent = `Modified ×${count} by ${by} (${at}). Cross-reference logistics parameters with your dispensing pharmacy.`;
        }
    }

    function populateMetadata(batchId, data, result) {
        document.getElementById("lblMedName").textContent = data ? (data.productName || "N/A") : "N/A";
        document.getElementById("lblBatch").textContent = batchId || "N/A";
        document.getElementById("lblGtin").textContent = data ? (data.gtinCode || "N/A") : "N/A";
        document.getElementById("lblSupplier").textContent = data ? (data.supplierName || "N/A") : "N/A";

        const lblExpiry = document.getElementById("lblExpiry");
        if (result && result.expiryInfo.isValid) {
            const d = result.expiryInfo.daysRemaining;
            if (d < 0) {
                lblExpiry.textContent = `${result.expiryStr} (Expired ${Math.abs(d)}d ago)`;
                lblExpiry.className = "font-semibold text-rose-400 text-right";
            } else if (d <= 30) {
                lblExpiry.textContent = `${result.expiryStr} (${d}d left)`;
                lblExpiry.className = "font-semibold text-amber-400 text-right";
            } else {
                lblExpiry.textContent = `${result.expiryStr} (Safe • ${d}d left)`;
                lblExpiry.className = "font-semibold text-emerald-400 text-right";
            }
        } else {
            lblExpiry.textContent = result ? result.expiryStr : "N/A";
            lblExpiry.className = "font-semibold pims-muted text-right";
        }

        const lblDigest = document.getElementById("lblDigest");
        if (lblDigest) {
            lblDigest.textContent = result && result.computedSignature
                ? `${result.computedSignature.slice(0, 14)}...${result.computedSignature.slice(-8)}`
                : "Unavailable";
        }
    }

    function renderOutcome(batchId, data, result, syncMs) {
        revealContent();
        populateMetadata(batchId, data, result);

        const icon = document.getElementById("statusIcon");
        const headline = document.getElementById("statusHeadline");
        const subtitle = document.getElementById("statusSubtitle");
        const guidance = document.getElementById("safetyGuidanceText");

        if (syncLatencyText) {
            const nowStr = new Date().toLocaleTimeString();
            syncLatencyText.textContent = syncMs !== null
                ? `Cloud telemetry synced in ${syncMs} ms • ${nowStr}`
                : `Live state mutation received • ${nowStr}`;
        }

        // Visual mapping strictly aligned with Thesis Table 4.2
        if (result.outcome === "AUTHORIZED") {
            mainCard.className = "w-full max-w-md pims-card rounded-2xl shadow-xl border-2 border-emerald-500/60 p-6 text-center transition-all duration-300";
            icon.textContent = "✓";
            icon.className = "w-20 h-20 rounded-full flex items-center justify-center mx-auto text-4xl mb-4 bg-emerald-500/15 text-emerald-400 border border-emerald-500/40";
            headline.textContent = "Genuine Medication";
            headline.className = "text-2xl font-bold text-emerald-400 tracking-tight";
            subtitle.textContent = "This product is crypto-certified, authentic, and safe for consumer use.";
            guidance.textContent = "Keep stored below 30°C in a dry environment away from direct sunlight. Take strictly as prescribed by your healthcare practitioner.";
            toggleWatermark(data);
        } else if (result.outcome === "RECALLED") {
            // Crimson Red High-Alert Warning Shield Blockout (Table 4.2)
            mainCard.className = "w-full max-w-md rounded-2xl shadow-2xl border-2 border-rose-500 bg-rose-950/90 text-rose-50 p-6 text-center transition-all duration-300";
            icon.textContent = "🚨";
            icon.className = "w-20 h-20 rounded-full flex items-center justify-center mx-auto text-4xl mb-4 bg-rose-500/25 text-rose-200 border-2 border-rose-400 animate-pulse";
            headline.textContent = "CRITICAL: Batch Recalled";
            headline.className = "text-2xl font-extrabold text-rose-200 tracking-tight";
            subtitle.textContent = "DO NOT CONSUME THIS MEDICINE. An active safety recall order has been issued for this batch.";
            guidance.textContent = "HIGH-ALERT RECALL BLOCKOUT: Stop use immediately and return this package to your dispensing pharmacy or clinic for safe replacement.";
            toggleWatermark(data);
        } else if (result.outcome === "TAMPERED") {
            // Pulsing Amber Security Exception Notification Card (Table 4.2)
            mainCard.className = "w-full max-w-md pims-card rounded-2xl shadow-2xl border-2 border-amber-500 p-6 text-center transition-all duration-300 pims-pulse-amber";
            icon.textContent = "⚠️";
            icon.className = "w-20 h-20 rounded-full flex items-center justify-center mx-auto text-4xl mb-4 bg-amber-500/20 text-amber-400 border border-amber-500/60";
            headline.textContent = "Security Exception: Tampered";
            headline.className = "text-2xl font-bold text-amber-400 tracking-tight";
            subtitle.textContent = result.signatureMismatch
                ? "Cryptographic SHA-256 signature mismatch! The QR label does not match the certified cloud record."
                : "This batch has been flagged TAMPERED pending pharmacy audit investigation.";
            guidance.textContent = "SECURITY AUDIT ALERT: Do not ingest this medication. Present this package immediately to a licensed pharmacist for verification.";
            toggleWatermark(data);
        } else if (result.outcome === "EXPIRED") {
            mainCard.className = "w-full max-w-md pims-card rounded-2xl shadow-xl border-2 border-amber-600/70 p-6 text-center transition-all duration-300";
            icon.textContent = "✕";
            icon.className = "w-20 h-20 rounded-full flex items-center justify-center mx-auto text-4xl mb-4 bg-amber-500/15 text-amber-400 border border-amber-500/40";
            headline.textContent = "Product Expired";
            headline.className = "text-2xl font-bold text-amber-400 tracking-tight";
            subtitle.textContent = "This medicine has passed its expiration date and is no longer certified safe for consumption.";
            guidance.textContent = "CONSUMER SAFETY GUIDANCE: Do not consume expired medication. Dispose of it safely via an authorized pharmacy or medical facility.";
            toggleWatermark(data);
        } else {
            mainCard.className = "w-full max-w-md pims-card rounded-2xl shadow-xl border-2 border-rose-500/70 p-6 text-center transition-all duration-300";
            icon.textContent = "🚨";
            icon.className = "w-20 h-20 rounded-full flex items-center justify-center mx-auto text-4xl mb-4 bg-rose-500/20 text-rose-400 border border-rose-500/50";
            headline.textContent = "Counterfeit / Unknown Batch";
            headline.className = "text-2xl font-bold text-rose-400 tracking-tight";
            subtitle.textContent = "Security check failed. This batch token does not exist in our certified pharmaceutical ledger.";
            guidance.textContent = "CRITICAL COMPLIANCE THREAT: Do not ingest this product. Contact your dispensing pharmacy or regulatory authority immediately.";
            toggleWatermark(null);
        }
    }

    function detachPreviousListener() {
        if (offlineFallbackTimer) {
            clearTimeout(offlineFallbackTimer);
            offlineFallbackTimer = null;
        }
        if (activeRef && activeCallback) {
            activeRef.off("value", activeCallback);
        }
        activeRef = null;
        activeCallback = null;
        lastLoggedOutcome = null;
    }

    function subscribePatientVerification(rawToken) {
        detachPreviousListener();
        setOfflineBanner(false);
        const parsed = parseScanPayload(rawToken);

        if (!parsed.batchId) {
            showLookupState();
            return;
        }

        showLoadingState();
        let initialLoad = true;
        const requestStart = performance.now();

        // Offline fallback timer: if device is offline and cached snapshot exists, show it gracefully
        offlineFallbackTimer = setTimeout(() => {
            if (!initialLoad) return;
            const cached = getCachedBatchSnapshot(parsed.batchId);
            if (cached && cached.data) {
                const cachedRes = evaluateBatchRecord(parsed.batchId, cached.data, parsed.sig);
                renderOutcome(parsed.batchId, cached.data, cachedRes, null);
                setOfflineBanner(true, cached.cachedAt);
                if (syncLatencyText) syncLatencyText.textContent = "Offline cached snapshot • Waiting for network";
            } else if (!navigator.onLine) {
                toast("You are offline and this batch has not been cached yet.", "warning");
            }
        }, navigator.onLine ? 4000 : 600);

        activeRef = db.ref("products/" + parsed.batchId);
        activeCallback = (snapshot) => {
            if (offlineFallbackTimer) {
                clearTimeout(offlineFallbackTimer);
                offlineFallbackTimer = null;
            }
            setOfflineBanner(false);

            const syncMs = initialLoad ? Math.round(performance.now() - requestStart) : null;
            const data = snapshot.val();
            if (data) cacheBatchSnapshot(parsed.batchId, data);

            const result = evaluateBatchRecord(parsed.batchId, data, parsed.sig);
            renderOutcome(parsed.batchId, data, result, syncMs);

            if (!initialLoad && result.outcome !== lastLoggedOutcome) {
                toast(`Live safety status updated to ${result.outcome}!`, result.outcome === "AUTHORIZED" ? "success" : "warning");
            }

            if (initialLoad || result.outcome !== lastLoggedOutcome) {
                const statusForLog = result.outcome === "AUTHORIZED"
                    ? "PATIENT_CONSUMER_PORTAL_SCAN"
                    : result.logStatus;

                pushAuditLog(db, {
                    scannedBatch: parsed.batchId,
                    medicationName: data ? (data.productName || "") : "",
                    verificationStatus: statusForLog,
                    checkpointLocation: initialLoad
                        ? "End-Consumer Patient Mobile Scan"
                        : "Live WebSocket Interception (Patient Portal)"
                });
                lastLoggedOutcome = result.outcome;
            }
            initialLoad = false;
        };

        activeRef.on("value", activeCallback, (err) => {
            console.error("Database connection error:", err);
            toast("Cloud connection error: " + err.message, "error");
            renderOutcome(parsed.batchId, null, {
                outcome: "UNKNOWN",
                expiryStr: "N/A",
                expiryInfo: { isValid: false },
                computedSignature: ""
            }, null);
        });
    }

    if (manualLookupForm) {
        manualLookupForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const val = manualBatchInput.value.trim();
            if (!val) {
                toast("Please enter a Batch ID (e.g. AMX501).", "warning");
                return;
            }
            const nextUrl = new URL(window.location.href);
            nextUrl.searchParams.set("batch", val);
            window.history.replaceState({}, "", nextUrl.toString());
            subscribePatientVerification(val);
        });
    }

    const changeBatchBtn = document.getElementById("changeBatchBtn");
    if (changeBatchBtn) {
        changeBatchBtn.addEventListener("click", () => {
            detachPreviousListener();
            showLookupState();
            if (manualBatchInput) manualBatchInput.focus();
        });
    }

    const urlParams = new URLSearchParams(window.location.search);
    const rawTokenInput = urlParams.get("batch") || urlParams.get("token");

    if (!rawTokenInput) {
        showLookupState();
    } else {
        subscribePatientVerification(rawTokenInput);
    }
})();
