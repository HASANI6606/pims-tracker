/**
 * PIMS — Pharmacist Administrative Workspace Controller (admin.html)
 * Manages Batch Registration, 180x180 SHA-256 QR Studio, Registered Batches,
 * Data Alteration Hub, Embedded Scanner, and Live Audit Ledger.
 */
(function () {
    "use strict";

    const { db, auth } = window.PIMS_FIREBASE;
    const {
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
        isLocalEnvironment,
        getSavedGatewayBaseUrl,
        saveGatewayBaseUrl,
        getPatientUrl,
        initThemeToggle,
        toast,
        downloadCsv,
        pushAuditLog,
        enableBfcacheReload
    } = window.PIMS;

    initThemeToggle("themeToggleBtn");
    enableBfcacheReload();

    let latestProductsCache = {};
    let cachedLogs = [];
    let latestAuditExportRows = [];
    let currentUserRole = null;
    let listenersStarted = false;
    let activeView = "studio";
    let activeBatchStatusFilter = "ALL";
    let activeLogFilter = "ALL";
    let qrScannerInstance = null;
    let stopAdminJsQrWatcher = null;
    let isHandlingAdminScan = false;
    const selectedBatchIds = new Set();
    let cachedStaffMap = {};
    let chartScanOutcomes = null;
    let chartExpiryHorizon = null;
    let chartTopValue = null;

    // Tracks the currently displayed QR asset (fixes download/print filename mismatch)
    let currentQrAsset = {
        batchId: "",
        productName: "",
        gtinCode: "",
        expiryDate: "",
        sig: "",
        url: ""
    };

    const viewTitles = {
        studio: "Inventory & QR Studio",
        batches: "Registered Batches",
        analytics: "Analytics & FEFO Dispense",
        alteration: "Data Alteration Hub",
        scanner: "Scanner & Verification",
        ledger: "Audit Ledger",
        staff: "Staff & Admin Manager"
    };

    function isAdmin() {
        return currentUserRole === "ADMIN";
    }

    // -------------------------------------------------------------------------
    // Public Gateway Base URL Config (solves VS Code Live Server -> Mobile Scan)
    // -------------------------------------------------------------------------
    const gatewayUrlInput = document.getElementById("gatewayUrlInput");
    const saveGatewayBtn = document.getElementById("saveGatewayBtn");
    const localEnvWarning = document.getElementById("localEnvWarning");

    function refreshGatewayWarning() {
        if (!localEnvWarning) return;
        const needsPublicUrl = isLocalEnvironment() && !getSavedGatewayBaseUrl();
        localEnvWarning.classList.toggle("hidden", !needsPublicUrl);
    }

    if (gatewayUrlInput) {
        gatewayUrlInput.value = getSavedGatewayBaseUrl();
        refreshGatewayWarning();
    }

    if (saveGatewayBtn && gatewayUrlInput) {
        saveGatewayBtn.addEventListener("click", () => {
            const saved = saveGatewayBaseUrl(gatewayUrlInput.value);
            refreshGatewayWarning();
            if (saved) {
                toast("Public Gateway URL saved for QR links.", "success");
            } else {
                toast("Cleared custom URL; QR links will use current host.", "info");
            }
            // Re-render current QR if one is displayed
            if (currentQrAsset.batchId) {
                drawQr(
                    currentQrAsset.batchId,
                    currentQrAsset.productName,
                    currentQrAsset.gtinCode,
                    currentQrAsset.expiryDate,
                    currentQrAsset.sig
                );
            }
        });
    }

    // -------------------------------------------------------------------------
    // Dynamic 180x180 QR Compilation (Thesis Section 3.4.1)
    // -------------------------------------------------------------------------
    function drawQr(batchId, productName, gtinCode, expiryDate, sig) {
        const el = document.getElementById("qrcode");
        const cap = document.getElementById("qrCaptionLabel");
        const compileBadge = document.getElementById("qrCompileTime");
        const link = document.getElementById("qrPatientLink");
        const dlBtn = document.getElementById("downloadQrBtn");
        const printBtn = document.getElementById("printQrBtn");
        const copyBtn = document.getElementById("copyQrLinkBtn");
        if (!el) return;

        const targetUrl = getPatientUrl(batchId, sig);
        const startTs = performance.now();

        el.innerHTML = "";
        new QRCode(el, {
            text: targetUrl,
            width: 180,
            height: 180,
            colorDark: "#000000",
            colorLight: "#ffffff",
            correctLevel: QRCode.CorrectLevel.M
        });

        const compileMs = Math.max(1, Math.round(performance.now() - startTs));

        currentQrAsset = {
            batchId,
            productName: productName || "Pharmaceutical Asset",
            gtinCode: gtinCode || "N/A",
            expiryDate: expiryDate || "N/A",
            sig: sig || "",
            url: targetUrl
        };

        if (cap) cap.textContent = `${batchId} • ${currentQrAsset.productName}`;
        const urlPreview = document.getElementById("qrEncodedUrlPreview");
        if (urlPreview) {
            urlPreview.textContent = targetUrl;
            urlPreview.classList.remove("hidden");
        }
        const localhostAlert = document.getElementById("qrLocalhostAlert");
        if (localhostAlert) {
            const isUnreachableOnPhone = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)|^file:\/\//i.test(targetUrl);
            localhostAlert.classList.toggle("hidden", !isUnreachableOnPhone);
        }
        if (compileBadge) {
            compileBadge.textContent = `Compiled 180×180px QR in ${compileMs} ms • SHA-256 Signed`;
            compileBadge.classList.remove("hidden");
        }
        if (link) {
            link.href = targetUrl;
            link.classList.remove("hidden");
        }
        if (dlBtn) dlBtn.classList.remove("hidden");
        if (printBtn) printBtn.classList.remove("hidden");
        if (copyBtn) copyBtn.classList.remove("hidden");

        // Sync hidden print label template
        const printName = document.getElementById("printLabelName");
        const printBatch = document.getElementById("printLabelBatch");
        const printMeta = document.getElementById("printLabelMeta");
        const printQrSlot = document.getElementById("printLabelQr");
        if (printName) printName.textContent = currentQrAsset.productName;
        if (printBatch) printBatch.textContent = `BATCH: ${batchId}`;
        if (printMeta) printMeta.textContent = `EXP: ${currentQrAsset.expiryDate}  |  GTIN: ${currentQrAsset.gtinCode}`;
        if (printQrSlot) {
            printQrSlot.innerHTML = "";
            new QRCode(printQrSlot, {
                text: targetUrl,
                width: 180,
                height: 180,
                colorDark: "#000000",
                colorLight: "#ffffff",
                correctLevel: QRCode.CorrectLevel.M
            });
        }
    }

    document.getElementById("downloadQrBtn").addEventListener("click", () => {
        const srcCanvas = document.querySelector("#qrcode canvas");
        if (!srcCanvas) {
            toast("Generate or select a batch QR first.", "warning");
            return;
        }
        // Bake a 32px ISO white quiet zone into the PNG so dark-mode phone screens scan cleanly
        const pad = 32;
        const out = document.createElement("canvas");
        out.width = srcCanvas.width + pad * 2;
        out.height = srcCanvas.height + pad * 2;
        const ctx = out.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(srcCanvas, pad, pad);

        const a = document.createElement("a");
        a.href = out.toDataURL("image/png");
        a.download = `${currentQrAsset.batchId || "pims_qr"}.png`;
        a.click();
        toast(`Saved ${currentQrAsset.batchId || "pims_qr"}.png (with white quiet zone)`, "success");
    });

    document.getElementById("printQrBtn").addEventListener("click", () => {
        if (!currentQrAsset.batchId) {
            toast("Generate or select a batch QR first.", "warning");
            return;
        }
        window.print();
    });

    document.getElementById("copyQrLinkBtn").addEventListener("click", () => {
        if (!currentQrAsset.url) return;
        navigator.clipboard.writeText(currentQrAsset.url)
            .then(() => toast("Patient verification link copied!", "success"))
            .catch(() => toast("Copy failed — right-click Open Link instead.", "warning"));
    });

    // -------------------------------------------------------------------------
    // Safety Status Mutation (3-State: AUTHORIZED / RECALLED / TAMPERED)
    // -------------------------------------------------------------------------
    function updateBatchSafetyStatus(batchId, nextStatus) {
        const currentUser = auth.currentUser;
        if (!currentUser || !isAdmin()) {
            toast("Only administrators can modify batch safety status.", "error");
            return;
        }
        const record = latestProductsCache[batchId] || {};
        const actor = currentUser.email || currentUser.uid;

        db.ref("products/" + batchId).update({
            safetyStatus: nextStatus,
            lastModifiedBy: actor,
            timestamp: new Date().toISOString()
        }).then(() => {
            return pushAuditLog(db, {
                scannedBatch: batchId,
                medicationName: record.productName || "",
                verificationStatus: `STATUS_${nextStatus}`,
                checkpointLocation: `Admin Safety Control (${actor})`
            });
        }).then(() => {
            toast(`Batch ${batchId} updated to ${nextStatus}`, nextStatus === "AUTHORIZED" ? "success" : "warning");
        }).catch((err) => {
            toast("Failed to update status: " + err.message, "error");
        });
    }

    // -------------------------------------------------------------------------
    // Defense-in-Depth: Step-Up Re-Authentication Gate & Idle Session Lock
    // Protects unattended admin workstations from rogue staff creation/deletion.
    // -------------------------------------------------------------------------
    const IDLE_LOCK_MS = 5 * 60 * 1000; // Auto-lock after 5 minutes of inactivity
    let idleTimerId = null;
    let isSessionLocked = false;
    let pendingReauthResolve = null;

    function verifyCurrentAdminPassword(password) {
        const user = auth.currentUser;
        if (!user || !user.email) {
            return Promise.reject(new Error("No authenticated admin session."));
        }
        const cred = firebase.auth.EmailAuthProvider.credential(user.email, password);
        return user.reauthenticateWithCredential(cred);
    }

    function logFailedReauthAttempt(actionSummary) {
        const actor = (auth.currentUser && auth.currentUser.email) || "Unknown";
        pushAuditLog(db, {
            scannedBatch: actor,
            verificationStatus: "CRITICAL_REAUTH_FAILED",
            checkpointLocation: `Blocked Step-Up Gate: ${actionSummary}`
        });
    }

    /**
     * Opens a masked password modal and verifies the logged-in admin's password
     * server-side via Firebase reauthenticateWithCredential before sensitive actions.
     */
    function requireAdminReauth(actionDescription) {
        return new Promise((resolve) => {
            const modal = document.getElementById("reauthModal");
            const descEl = document.getElementById("reauthActionDesc");
            const pwdInput = document.getElementById("reauthPasswordInput");
            const errBox = document.getElementById("reauthErrorBox");
            if (!modal || !pwdInput) return resolve(false);

            pendingReauthResolve = { resolve, actionDescription };
            if (descEl) descEl.textContent = actionDescription;
            if (errBox) {
                errBox.textContent = "";
                errBox.classList.add("hidden");
            }
            pwdInput.value = "";
            modal.classList.remove("hidden");
            setTimeout(() => pwdInput.focus(), 50);
        });
    }

    function closeReauthModal(approved) {
        const modal = document.getElementById("reauthModal");
        if (modal) modal.classList.add("hidden");
        const pwdInput = document.getElementById("reauthPasswordInput");
        if (pwdInput) pwdInput.value = "";
        if (pendingReauthResolve) {
            const { resolve } = pendingReauthResolve;
            pendingReauthResolve = null;
            resolve(Boolean(approved));
        }
    }

    const reauthForm = document.getElementById("reauthForm");
    if (reauthForm) {
        reauthForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const pwdInput = document.getElementById("reauthPasswordInput");
            const errBox = document.getElementById("reauthErrorBox");
            const confirmBtn = document.getElementById("reauthConfirmBtn");
            const pwd = pwdInput ? pwdInput.value : "";
            if (!pwd) return;

            if (errBox) errBox.classList.add("hidden");
            if (confirmBtn) {
                confirmBtn.disabled = true;
                confirmBtn.textContent = "Verifying...";
            }

            const actionLabel = (pendingReauthResolve && pendingReauthResolve.actionDescription) || "Privileged Action";

            verifyCurrentAdminPassword(pwd)
                .then(() => {
                    closeReauthModal(true);
                })
                .catch(() => {
                    logFailedReauthAttempt(actionLabel);
                    if (errBox) {
                        errBox.textContent = "Incorrect administrator password. This failed attempt has been logged to the Audit Ledger.";
                        errBox.classList.remove("hidden");
                    }
                    if (pwdInput) {
                        pwdInput.value = "";
                        pwdInput.focus();
                    }
                })
                .finally(() => {
                    if (confirmBtn) {
                        confirmBtn.disabled = false;
                        confirmBtn.textContent = "Verify & Proceed";
                    }
                });
        });
    }

    const reauthCancelBtn = document.getElementById("reauthCancelBtn");
    const reauthCancelX = document.getElementById("reauthCancelX");
    if (reauthCancelBtn) reauthCancelBtn.addEventListener("click", () => closeReauthModal(false));
    if (reauthCancelX) reauthCancelX.addEventListener("click", () => closeReauthModal(false));

    // Session Lock Screen (Manual Lock button + 5-min Idle Auto-Lock)
    function lockAdminWorkstation(reason) {
        if (isSessionLocked || !auth.currentUser) return;
        isSessionLocked = true;
        stopEmbeddedScanner();
        closeReauthModal(false);

        const overlay = document.getElementById("sessionLockOverlay");
        const reasonEl = document.getElementById("lockReasonText");
        const emailEl = document.getElementById("lockEmailLabel");
        const errBox = document.getElementById("unlockErrorBox");
        const pwdInput = document.getElementById("unlockPasswordInput");

        if (reasonEl) reasonEl.textContent = reason || "Session locked to protect unattended clinical controls.";
        if (emailEl) emailEl.textContent = auth.currentUser.email || auth.currentUser.uid;
        if (errBox) errBox.classList.add("hidden");
        if (pwdInput) pwdInput.value = "";
        if (overlay) overlay.classList.remove("hidden");
        setTimeout(() => pwdInput && pwdInput.focus(), 60);
    }

    function resetIdleTimer() {
        if (idleTimerId) clearTimeout(idleTimerId);
        if (isSessionLocked || !isAdmin()) return;
        idleTimerId = setTimeout(() => {
            lockAdminWorkstation("Auto-locked after 5 minutes of inactivity.");
        }, IDLE_LOCK_MS);
    }

    ["mousemove", "keydown", "click", "scroll", "touchstart"].forEach((evt) => {
        document.addEventListener(evt, resetIdleTimer, { passive: true });
    });

    const lockSessionBtn = document.getElementById("lockSessionBtn");
    if (lockSessionBtn) {
        lockSessionBtn.addEventListener("click", () => {
            lockAdminWorkstation("Workstation locked manually by administrator.");
        });
    }

    const unlockForm = document.getElementById("unlockForm");
    if (unlockForm) {
        unlockForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const pwdInput = document.getElementById("unlockPasswordInput");
            const errBox = document.getElementById("unlockErrorBox");
            const btn = document.getElementById("unlockSubmitBtn");
            const pwd = pwdInput ? pwdInput.value : "";
            if (!pwd) return;

            if (errBox) errBox.classList.add("hidden");
            if (btn) {
                btn.disabled = true;
                btn.textContent = "Verifying...";
            }

            verifyCurrentAdminPassword(pwd)
                .then(() => {
                    isSessionLocked = false;
                    const overlay = document.getElementById("sessionLockOverlay");
                    if (overlay) overlay.classList.add("hidden");
                    if (pwdInput) pwdInput.value = "";
                    resetIdleTimer();
                    toast("Workstation unlocked.", "success");
                })
                .catch(() => {
                    logFailedReauthAttempt("Workstation Unlock");
                    if (errBox) {
                        errBox.textContent = "Wrong password. Unauthorized unlock attempt logged.";
                        errBox.classList.remove("hidden");
                    }
                    if (pwdInput) {
                        pwdInput.value = "";
                        pwdInput.focus();
                    }
                })
                .finally(() => {
                    if (btn) {
                        btn.disabled = false;
                        btn.textContent = "🔓 Unlock Workspace";
                    }
                });
        });
    }

    const lockSignOutBtn = document.getElementById("lockSignOutBtn");
    if (lockSignOutBtn) {
        lockSignOutBtn.addEventListener("click", () => {
            stopEmbeddedScanner();
            auth.signOut().then(() => window.location.replace("login.html"));
        });
    }

    // -------------------------------------------------------------------------
    // Permanent Batch Deletion with Step-Up Re-Auth & Audit Log
    // -------------------------------------------------------------------------
    function deleteBatchWithAudit(batchId, sourceLabel) {
        const currentUser = auth.currentUser;
        if (!currentUser || !isAdmin()) {
            toast("Access Denied: Only administrators can delete batches.", "error");
            return;
        }
        const cleanId = sanitizeKey(batchId);
        if (!cleanId) {
            toast("Please enter a valid Batch ID.", "warning");
            return;
        }

        const record = latestProductsCache[cleanId];
        const medName = record && record.productName ? record.productName : "Unknown Asset";

        requireAdminReauth(`Permanently delete batch "${cleanId}" (${medName}) from Firebase RTDB.`).then((approved) => {
            if (!approved) return;

            const actor = currentUser.email || currentUser.uid;
            db.ref("products/" + cleanId).remove()
                .then(() => pushAuditLog(db, {
                    scannedBatch: cleanId,
                    medicationName: medName,
                    verificationStatus: "DELETED_BY_ADMIN",
                    checkpointLocation: `${sourceLabel} (${actor})`,
                    extra: { action: "DELETE_BATCH", deletedBy: actor }
                }))
                .then(() => {
                    if (document.getElementById("editBatchId").value.trim() === cleanId) {
                        clearAlterationForm();
                    }
                    toast(`Batch ${cleanId} deleted and logged.`, "info");
                })
                .catch((err) => toast("Delete error: " + err.message, "error"));
        });
    }

    // -------------------------------------------------------------------------
    // Inventory Analytics KPIs + Registered Batches Table
    // -------------------------------------------------------------------------
    function updateInventoryKpis(data) {
        const keys = data ? Object.keys(data) : [];
        let authorized = 0;
        let flagged = 0;
        let expiringSoonOrExpired = 0;
        let lowStock = 0;
        let totalValue = 0;

        keys.forEach((id) => {
            const p = data[id] || {};
            const st = String(p.safetyStatus || "AUTHORIZED").toUpperCase();
            if (st === "AUTHORIZED") authorized++;
            else flagged++;

            const expInfo = evaluateExpiry(getExpiryString(p));
            if (expInfo.isExpired || expInfo.isExpiringSoon) expiringSoonOrExpired++;

            const stock = Number(p.stockCount || 0);
            const price = Number(p.unitPrice || 0);
            if (stock <= 20) lowStock++;
            if (!Number.isNaN(stock) && !Number.isNaN(price)) {
                totalValue += stock * price;
            }
        });

        const setTxt = (id, val) => {
            const el = document.getElementById(id);
            if (el) el.textContent = val;
        };

        setTxt("kpiTotalBatches", keys.length);
        setTxt("kpiAuthorizedBatches", authorized);
        setTxt("kpiFlaggedBatches", flagged);
        setTxt("kpiExpiringBatches", expiringSoonOrExpired);
        setTxt("kpiLowStockBatches", lowStock);
        setTxt("kpiInventoryValue", `RM ${totalValue.toFixed(2)}`);
    }

    // -------------------------------------------------------------------------
    // Top-Bar Expiry, Low-Stock & Safety Alert Bell
    // -------------------------------------------------------------------------
    const alertBellBtn = document.getElementById("alertBellBtn");
    const alertDropdown = document.getElementById("alertDropdown");
    const closeAlertDropdownBtn = document.getElementById("closeAlertDropdownBtn");

    function closeAlertsDropdown() {
        if (alertDropdown) alertDropdown.classList.add("hidden");
    }

    if (alertBellBtn && alertDropdown) {
        alertBellBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            alertDropdown.classList.toggle("hidden");
        });
        alertDropdown.addEventListener("click", (e) => e.stopPropagation());
        document.addEventListener("click", closeAlertsDropdown);
    }
    if (closeAlertDropdownBtn) {
        closeAlertDropdownBtn.addEventListener("click", closeAlertsDropdown);
    }

    function renderOperationalAlerts(data) {
        const badgeEl = document.getElementById("alertBadgeCount");
        const summaryEl = document.getElementById("alertSummaryBadges");
        const listEl = document.getElementById("alertListContainer");
        if (!badgeEl || !summaryEl || !listEl) return;

        const alerts = [];
        let criticalCount = 0;
        let expiryCount = 0;
        let lowStockCount = 0;

        Object.keys(data || {}).forEach((id) => {
            const p = data[id] || {};
            const name = p.productName || id;
            const status = String(p.safetyStatus || "AUTHORIZED").toUpperCase();
            const expStr = getExpiryString(p);
            const expInfo = evaluateExpiry(expStr);
            const stock = Number(p.stockCount ?? 0);

            if (status === "RECALLED" || status === "TAMPERED") {
                criticalCount++;
                alerts.push({
                    priority: 1,
                    tone: status === "RECALLED" ? "text-rose-400" : "text-amber-400",
                    icon: status === "RECALLED" ? "🚨" : "⚠️",
                    title: `${status}: ${name}`,
                    detail: `Batch ${id} requires immediate quarantine / audit.`,
                    action: () => {
                        document.getElementById("batchFilterInput").value = id;
                        switchView("batches");
                        renderBatchesTable(latestProductsCache);
                    }
                });
            }

            if (expInfo.isExpired) {
                expiryCount++;
                alerts.push({
                    priority: 2,
                    tone: "text-rose-400",
                    icon: "⏰",
                    title: `Expired: ${name}`,
                    detail: `Batch ${id} expired ${Math.abs(expInfo.daysRemaining)}d ago (${expStr}).`,
                    action: () => {
                        document.getElementById("batchFilterInput").value = id;
                        switchView("batches");
                        renderBatchesTable(latestProductsCache);
                    }
                });
            } else if (expInfo.isExpiringSoon) {
                expiryCount++;
                alerts.push({
                    priority: 3,
                    tone: "text-amber-400",
                    icon: "📅",
                    title: `Expiring Soon: ${name}`,
                    detail: `Batch ${id} expires in ${expInfo.daysRemaining}d (${expStr}).`,
                    action: () => {
                        document.getElementById("batchFilterInput").value = id;
                        switchView("batches");
                        renderBatchesTable(latestProductsCache);
                    }
                });
            }

            if (!Number.isNaN(stock) && stock <= 20) {
                lowStockCount++;
                alerts.push({
                    priority: 4,
                    tone: "text-amber-300",
                    icon: "📉",
                    title: `Low Stock (${stock} left): ${name}`,
                    detail: `Batch ${id} is below reorder threshold (≤ 20 units). Click to update stock.`,
                    action: () => {
                        document.getElementById("editBatchId").value = id;
                        loadProductForAlteration(id);
                        switchView("alteration");
                    }
                });
            }
        });

        alerts.sort((a, b) => a.priority - b.priority);

        if (alerts.length === 0) {
            badgeEl.classList.add("hidden");
            summaryEl.textContent = "All batches healthy — no alerts";
            listEl.innerHTML = '<div class="p-5 text-center pims-muted italic">No expired, low-stock, or safety alerts.</div>';
            return;
        }

        badgeEl.textContent = alerts.length > 99 ? "99+" : String(alerts.length);
        badgeEl.classList.remove("hidden");
        summaryEl.textContent = `${criticalCount} safety • ${expiryCount} expiry • ${lowStockCount} low stock`;

        listEl.innerHTML = "";
        alerts.forEach((item) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "w-full text-left px-4 py-3 hover:bg-slate-500/10 transition flex items-start gap-2.5 cursor-pointer";

            const iconSpan = document.createElement("span");
            iconSpan.className = "text-sm leading-none mt-0.5 shrink-0";
            iconSpan.textContent = item.icon;

            const bodyDiv = document.createElement("div");
            bodyDiv.className = "min-w-0";
            const titleDiv = document.createElement("div");
            titleDiv.className = `font-bold truncate ${item.tone}`;
            titleDiv.textContent = item.title;
            const detailDiv = document.createElement("div");
            detailDiv.className = "pims-muted mt-0.5 leading-snug";
            detailDiv.textContent = item.detail;

            bodyDiv.appendChild(titleDiv);
            bodyDiv.appendChild(detailDiv);
            btn.appendChild(iconSpan);
            btn.appendChild(bodyDiv);

            btn.addEventListener("click", () => {
                closeAlertsDropdown();
                item.action();
            });
            listEl.appendChild(btn);
        });
    }

    // -------------------------------------------------------------------------
    // Bulk A4 QR Label Printing Selection Helpers
    // -------------------------------------------------------------------------
    function updateSelectedBatchCounter() {
        // Prune deleted IDs
        Array.from(selectedBatchIds).forEach((id) => {
            if (!latestProductsCache[id]) selectedBatchIds.delete(id);
        });
        const countEl = document.getElementById("selectedBatchCount");
        if (countEl) countEl.textContent = String(selectedBatchIds.size);
    }

    const selectAllBatchesCb = document.getElementById("selectAllBatches");
    if (selectAllBatchesCb) {
        selectAllBatchesCb.addEventListener("change", () => {
            const visibleCheckboxes = document.querySelectorAll(".batch-select-cb");
            visibleCheckboxes.forEach((cb) => {
                cb.checked = selectAllBatchesCb.checked;
                if (cb.checked) selectedBatchIds.add(cb.dataset.batchId);
                else selectedBatchIds.delete(cb.dataset.batchId);
            });
            updateSelectedBatchCounter();
        });
    }

    const printBulkQrBtn = document.getElementById("printBulkQrBtn");
    if (printBulkQrBtn) {
        printBulkQrBtn.addEventListener("click", () => {
            updateSelectedBatchCounter();
            if (selectedBatchIds.size === 0) {
                toast("Select at least one batch checkbox first to print A4 labels.", "warning");
                return;
            }
            const sheet = document.getElementById("pimsBulkPrintSheet");
            if (!sheet) return;

            const copies = Math.max(1, parseInt(document.getElementById("bulkCopiesSelect")?.value || "1", 10));
            sheet.innerHTML = "";

            Array.from(selectedBatchIds).forEach((id) => {
                const p = latestProductsCache[id];
                if (!p) return;
                const exp = getExpiryString(p);
                const sig = p.cryptoSignature || computeSignature(id, p.productName || "", p.gtinCode || "", exp);
                const url = getPatientUrl(id, sig);

                for (let c = 0; c < copies; c++) {
                    const card = document.createElement("div");
                    card.className = "pims-bulk-sticker";

                    const hdr = document.createElement("div");
                    hdr.style.cssText = "font-size:9px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:3px;";
                    hdr.textContent = "PIMS • PHARMACEUTICAL LABEL";

                    const med = document.createElement("div");
                    med.style.cssText = "font-size:12px;font-weight:800;line-height:1.2;margin-bottom:2px;";
                    med.textContent = p.productName || "Medication";

                    const bIdEl = document.createElement("div");
                    bIdEl.style.cssText = "font-size:10px;font-family:monospace;font-weight:700;margin-bottom:6px;";
                    bIdEl.textContent = `BATCH: ${id}`;

                    const qrWrap = document.createElement("div");
                    qrWrap.style.cssText = "display:flex;justify-content:center;padding:6px;background:#ffffff;";

                    const meta = document.createElement("div");
                    meta.style.cssText = "font-size:9px;font-family:monospace;margin-top:5px;";
                    meta.textContent = `EXP: ${exp} | GTIN: ${p.gtinCode || "N/A"}`;

                    card.appendChild(hdr);
                    card.appendChild(med);
                    card.appendChild(bIdEl);
                    card.appendChild(qrWrap);
                    card.appendChild(meta);
                    sheet.appendChild(card);

                    new QRCode(qrWrap, {
                        text: url,
                        width: 128,
                        height: 128,
                        colorDark: "#000000",
                        colorLight: "#ffffff",
                        correctLevel: QRCode.CorrectLevel.M
                    });
                }
            });

            document.body.classList.add("printing-bulk");
            const cleanup = () => {
                document.body.classList.remove("printing-bulk");
                window.removeEventListener("afterprint", cleanup);
            };
            window.addEventListener("afterprint", cleanup);
            setTimeout(() => {
                window.print();
                setTimeout(cleanup, 1500);
            }, 120);
        });
    }

    function renderBatchesTable(data) {
        updateInventoryKpis(data);
        renderOperationalAlerts(data);
        updateSelectedBatchCounter();

        const tbody = document.getElementById("productsTableBody");
        if (!tbody) return;
        tbody.innerHTML = "";

        const filterQ = (document.getElementById("batchFilterInput")?.value || "").trim().toLowerCase();
        const keys = data ? Object.keys(data).filter((id) => {
            const p = data[id] || {};
            const status = String(p.safetyStatus || "AUTHORIZED").toUpperCase();
            const expInfo = evaluateExpiry(getExpiryString(p));

            if (activeBatchStatusFilter === "EXPIRED") {
                if (!expInfo.isExpired) return false;
            } else if (activeBatchStatusFilter !== "ALL" && status !== activeBatchStatusFilter) {
                return false;
            }

            if (!filterQ) return true;
            return `${id} ${p.productName || ""} ${p.supplierName || ""} ${p.gtinCode || ""} ${status}`
                .toLowerCase()
                .includes(filterQ);
        }) : [];

        if (!keys.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="py-8 text-center pims-muted italic">No matching pharmaceutical batches found.</td></tr>';
            if (selectAllBatchesCb) selectAllBatchesCb.checked = false;
            return;
        }

        keys.forEach((id) => {
            const p = data[id] || {};
            const name = p.productName || "Unknown Asset";
            const supplier = p.supplierName || "—";
            const exp = getExpiryString(p);
            const expInfo = evaluateExpiry(exp);
            const stock = p.stockCount ?? "—";
            const price = p.unitPrice !== undefined ? `RM ${Number(p.unitPrice).toFixed(2)}` : "—";
            const badge = getSafetyStatusBadge(p.safetyStatus);

            const tr = document.createElement("tr");
            tr.className = "hover:bg-slate-500/5 transition";

            // Col 0: Selection Checkbox for Bulk A4 Print
            const tdCheck = document.createElement("td");
            tdCheck.className = "py-3.5 px-3 text-center";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.className = "batch-select-cb cursor-pointer";
            cb.dataset.batchId = id;
            cb.checked = selectedBatchIds.has(id);
            cb.addEventListener("change", () => {
                if (cb.checked) selectedBatchIds.add(id);
                else selectedBatchIds.delete(id);
                updateSelectedBatchCounter();
                if (selectAllBatchesCb) {
                    const allCbs = Array.from(document.querySelectorAll(".batch-select-cb"));
                    selectAllBatchesCb.checked = allCbs.length > 0 && allCbs.every((x) => x.checked);
                }
            });
            tdCheck.appendChild(cb);
            tr.appendChild(tdCheck);

            // Col 1: Medication & Supplier
            const tdMed = document.createElement("td");
            tdMed.className = "py-3.5 px-4";
            const medTitle = document.createElement("div");
            medTitle.className = "font-semibold";
            medTitle.textContent = name;
            const medSub = document.createElement("div");
            medSub.className = "text-[11px] pims-muted";
            medSub.textContent = supplier;
            tdMed.appendChild(medTitle);
            tdMed.appendChild(medSub);

            // Col 2: Batch ID + Altered Badge
            const tdBatch = document.createElement("td");
            tdBatch.className = "py-3.5 px-4 font-mono text-xs";
            const batchSpan = document.createElement("span");
            batchSpan.textContent = id;
            tdBatch.appendChild(batchSpan);
            if (p.isAltered) {
                const wm = document.createElement("span");
                wm.className = "ml-1.5 px-1.5 py-0.5 text-[10px] font-bold rounded bg-amber-500/20 text-amber-400 border border-amber-500/40";
                wm.textContent = `⚠️×${p.alterationCount || 1}`;
                tdBatch.appendChild(wm);
            }

            // Col 3: Stock & Price
            const tdInv = document.createElement("td");
            tdInv.className = "py-3.5 px-4 text-xs";
            const stockLine = document.createElement("div");
            stockLine.className = Number(stock) <= 20 ? "font-bold text-amber-400" : "font-medium";
            stockLine.textContent = `${stock} units`;
            const priceLine = document.createElement("div");
            priceLine.className = "pims-muted";
            priceLine.textContent = price;
            tdInv.appendChild(stockLine);
            tdInv.appendChild(priceLine);

            // Col 4: Expiration
            const tdExp = document.createElement("td");
            tdExp.className = "py-3.5 px-4 text-xs whitespace-nowrap";
            const expLine = document.createElement("div");
            expLine.textContent = exp;
            if (expInfo.isExpired) {
                expLine.className = "font-bold text-rose-400";
                const tag = document.createElement("div");
                tag.className = "text-[10px] text-rose-400";
                tag.textContent = `Expired ${Math.abs(expInfo.daysRemaining)}d ago`;
                tdExp.appendChild(expLine);
                tdExp.appendChild(tag);
            } else if (expInfo.isExpiringSoon) {
                expLine.className = "font-semibold text-amber-400";
                const tag = document.createElement("div");
                tag.className = "text-[10px] text-amber-400";
                tag.textContent = `${expInfo.daysRemaining}d remaining`;
                tdExp.appendChild(expLine);
                tdExp.appendChild(tag);
            } else {
                tdExp.appendChild(expLine);
            }

            // Col 5: Safety Status Pill
            const tdStatus = document.createElement("td");
            tdStatus.className = "py-3.5 px-4";
            const statusPill = document.createElement("span");
            statusPill.className = `inline-block px-2.5 py-0.5 text-xs rounded-full ${badge.className}`;
            statusPill.textContent = badge.status;
            tdStatus.appendChild(statusPill);

            // Col 6: Actions
            const tdActions = document.createElement("td");
            tdActions.className = "py-3.5 px-4 text-right whitespace-nowrap space-x-1.5";

            const viewBtn = document.createElement("button");
            viewBtn.type = "button";
            viewBtn.className = "px-2.5 py-1 text-xs font-semibold rounded bg-blue-950/80 text-blue-300 border border-blue-800/60 hover:bg-blue-900 cursor-pointer";
            viewBtn.textContent = "QR";
            viewBtn.title = "View & Print QR Label";
            viewBtn.addEventListener("click", () => {
                const rec = latestProductsCache[id] || {};
                drawQr(id, rec.productName, rec.gtinCode, getExpiryString(rec), rec.cryptoSignature || "");
                switchView("studio");
            });

            // 3-State Safety Selector (AUTHORIZED / RECALLED / TAMPERED)
            const statusSelect = document.createElement("select");
            statusSelect.className = "pims-input px-2 py-1 text-xs rounded border cursor-pointer";
            statusSelect.title = "Change Safety Status";
            ["AUTHORIZED", "RECALLED", "TAMPERED"].forEach((optVal) => {
                const opt = document.createElement("option");
                opt.value = optVal;
                opt.textContent = optVal;
                if (badge.status === optVal) opt.selected = true;
                statusSelect.appendChild(opt);
            });
            statusSelect.addEventListener("change", () => {
                updateBatchSafetyStatus(id, statusSelect.value);
            });

            const alterBtn = document.createElement("button");
            alterBtn.type = "button";
            alterBtn.className = "px-2.5 py-1 text-xs font-semibold rounded bg-amber-950/80 text-amber-300 border border-amber-800/60 hover:bg-amber-900 cursor-pointer";
            alterBtn.textContent = "Alter";
            alterBtn.addEventListener("click", () => {
                document.getElementById("editBatchId").value = id;
                loadProductForAlteration(id);
                switchView("alteration");
            });

            tdActions.appendChild(viewBtn);
            tdActions.appendChild(statusSelect);
            tdActions.appendChild(alterBtn);

            if (isAdmin()) {
                const deleteBtn = document.createElement("button");
                deleteBtn.type = "button";
                deleteBtn.className = "px-2.5 py-1 text-xs font-semibold rounded bg-rose-950/90 text-rose-300 border border-rose-700/70 hover:bg-rose-900 cursor-pointer";
                deleteBtn.textContent = "🗑️";
                deleteBtn.title = "Delete Batch (Admin)";
                deleteBtn.addEventListener("click", () => deleteBatchWithAudit(id, "Registered Batches"));
                tdActions.appendChild(deleteBtn);
            }

            tr.appendChild(tdMed);
            tr.appendChild(tdBatch);
            tr.appendChild(tdInv);
            tr.appendChild(tdExp);
            tr.appendChild(tdStatus);
            tr.appendChild(tdActions);
            tbody.appendChild(tr);
        });

        if (selectAllBatchesCb) {
            const allCbs = Array.from(document.querySelectorAll(".batch-select-cb"));
            selectAllBatchesCb.checked = allCbs.length > 0 && allCbs.every((x) => x.checked);
        }
    }

    document.getElementById("batchFilterInput").addEventListener("input", () => renderBatchesTable(latestProductsCache));

    document.querySelectorAll(".batch-flt").forEach((btn) => {
        btn.addEventListener("click", () => {
            activeBatchStatusFilter = btn.dataset.batchFlt;
            document.querySelectorAll(".batch-flt").forEach((b) => {
                b.className = b.dataset.batchFlt === activeBatchStatusFilter
                    ? "batch-flt px-2.5 py-1 rounded bg-blue-600 text-white font-semibold cursor-pointer"
                    : "batch-flt px-2.5 py-1 rounded border border-[var(--border-subtle)] pims-muted cursor-pointer";
            });
            renderBatchesTable(latestProductsCache);
        });
    });

    // -------------------------------------------------------------------------
    // Sidebar View Navigation (cleanly stops camera when leaving Scanner view)
    // -------------------------------------------------------------------------
    function setAdminScannerStatus(msg, tone) {
        const bar = document.getElementById("adminScannerStatusBar");
        if (!bar) return;
        const tones = {
            ready: "text-emerald-400",
            busy: "text-blue-400",
            warn: "text-amber-400",
            error: "text-rose-400"
        };
        bar.className = `text-xs font-medium text-center ${tones[tone] || "pims-muted"}`;
        bar.textContent = msg;
    }

    function stopEmbeddedScanner() {
        isHandlingAdminScan = false;
        if (stopAdminJsQrWatcher) {
            stopAdminJsQrWatcher();
            stopAdminJsQrWatcher = null;
        }
        if (qrScannerInstance) {
            const inst = qrScannerInstance;
            qrScannerInstance = null;
            inst.clear().catch(() => {});
        }
    }

    function startEmbeddedScanner() {
        stopEmbeddedScanner();
        if (typeof Html5QrcodeScanner === "undefined") return;

        if (!window.isSecureContext) {
            setAdminScannerStatus("⚠️ Camera requires HTTPS or localhost. Use Upload QR Image or Manual Input below.", "warn");
        } else {
            setAdminScannerStatus("📷 Ready — supports normal, inverted (dark mode), and mirrored webcams.", "ready");
        }

        const readerEl = document.getElementById("reader");
        if (readerEl) readerEl.innerHTML = "";

        const onDecoded = (decodedText) => {
            if (isHandlingAdminScan) return;
            isHandlingAdminScan = true;
            if (stopAdminJsQrWatcher) {
                stopAdminJsQrWatcher();
                stopAdminJsQrWatcher = null;
            }
            handleEmbeddedScan(decodedText, true);
        };

        try {
            qrScannerInstance = new Html5QrcodeScanner("reader", createQrScannerConfig(), false);
            qrScannerInstance.render(onDecoded, () => {});
            stopAdminJsQrWatcher = startJsQrWatch("reader", onDecoded);
        } catch (err) {
            console.warn("Embedded scanner init failed:", err);
            setAdminScannerStatus("Camera init error: " + err.message, "error");
        }
    }

    function switchView(viewName) {
        if (activeView === "scanner" && viewName !== "scanner") {
            stopEmbeddedScanner();
        }
        activeView = viewName;

        document.querySelectorAll(".view-section").forEach((sec) => sec.classList.add("hidden"));
        const target = document.getElementById("view-" + viewName);
        if (target) target.classList.remove("hidden");

        document.querySelectorAll(".nav-btn").forEach((btn) => {
            btn.classList.toggle("active", btn.dataset.view === viewName);
        });

        const topbarTitle = document.getElementById("topbarTitle");
        if (topbarTitle) topbarTitle.textContent = viewTitles[viewName] || "PIMS Workspace";

        if (viewName === "scanner") {
            startEmbeddedScanner();
        }
        if (viewName === "analytics") {
            renderAnalyticsDashboard();
        }
    }

    document.querySelectorAll(".nav-btn").forEach((btn) => {
        btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    // -------------------------------------------------------------------------
    // Batch Registration Form (writes BOTH expiryDate & expiryTimestamp)
    // -------------------------------------------------------------------------
    document.getElementById("productForm").addEventListener("submit", (e) => {
        e.preventDefault();
        const currentUser = auth.currentUser;
        if (!currentUser || !isAdmin()) return window.location.replace("login.html");

        const batchId = sanitizeKey(document.getElementById("batchId").value);
        const prodName = document.getElementById("prodName").value.trim();
        const gtin = document.getElementById("gtin").value.trim();
        const expiryDate = document.getElementById("expiryDate").value;
        const supplier = document.getElementById("supplierInput").value.trim();
        const stock = parseInt(document.getElementById("stockInput").value, 10);
        const price = parseFloat(document.getElementById("priceInput").value);

        if (!batchId || !prodName || !gtin || !expiryDate || !supplier || Number.isNaN(stock) || Number.isNaN(price)) {
            toast("Please fill in all fields accurately.", "warning");
            return;
        }

        const manifest =
            "CONFIRM BATCH REGISTRATION\n\n" +
            `Batch ID : ${batchId}\n` +
            `Medicine : ${prodName}\n` +
            `GTIN     : ${gtin}\n` +
            `Expiry   : ${expiryDate}\n` +
            `Supplier : ${supplier}\n` +
            `Stock    : ${stock} Units\n` +
            `Price    : RM ${price.toFixed(2)}`;

        if (!confirm(manifest)) return;

        const sig = computeSignature(batchId, prodName, gtin, expiryDate);
        const nowIso = new Date().toISOString();

        db.ref("products/" + batchId).set({
            productId: batchId,
            productName: prodName,
            gtinCode: gtin,
            expiryDate: expiryDate,
            expiryTimestamp: expiryDate,
            safetyStatus: "AUTHORIZED",
            cryptoSignature: sig,
            supplierName: supplier,
            stockCount: stock,
            unitPrice: price,
            isAltered: false,
            alterationCount: 0,
            lastModifiedBy: currentUser.email || currentUser.uid,
            timestamp: nowIso
        }, (err) => {
            if (err) {
                toast("Cloud sync error: " + err.message, "error");
            } else {
                drawQr(batchId, prodName, gtin, expiryDate, sig);
                toast(`Batch ${batchId} signed & synced to Firebase!`, "success");
            }
        });
    });

    // -------------------------------------------------------------------------
    // Data Alteration Hub
    // -------------------------------------------------------------------------
    function clearAlterationForm() {
        document.getElementById("editBatchId").value = "";
        document.getElementById("editStock").value = "";
        document.getElementById("editPrice").value = "";
        const preview = document.getElementById("alterationBatchPreview");
        if (preview) preview.classList.add("hidden");
    }

    function loadProductForAlteration(rawId) {
        const batchId = sanitizeKey(rawId || document.getElementById("editBatchId").value);
        if (!batchId) {
            toast("Enter a Target Batch ID first.", "warning");
            return;
        }
        db.ref("products/" + batchId).once("value").then((snap) => {
            if (!snap.exists()) {
                toast(`No batch found matching "${batchId}".`, "error");
                return;
            }
            const d = snap.val();
            document.getElementById("editStock").value = d.stockCount ?? 0;
            document.getElementById("editPrice").value = d.unitPrice ?? 0;

            const preview = document.getElementById("alterationBatchPreview");
            if (preview) {
                preview.classList.remove("hidden");
                preview.textContent = `Loaded: ${d.productName || batchId} • Expiry: ${getExpiryString(d)} • Status: ${d.safetyStatus || "AUTHORIZED"} • Prior Alterations: ${d.alterationCount || 0}`;
            }
            toast(`Loaded batch ${batchId}`, "info");
        }).catch((err) => toast("Fetch error: " + err.message, "error"));
    }

    document.getElementById("loadProductBtn").addEventListener("click", () => loadProductForAlteration());

    document.getElementById("submitAlterationBtn").addEventListener("click", () => {
        const currentUser = auth.currentUser;
        if (!currentUser || !isAdmin()) return;

        const batchId = sanitizeKey(document.getElementById("editBatchId").value);
        const newStock = parseInt(document.getElementById("editStock").value, 10);
        const newPrice = parseFloat(document.getElementById("editPrice").value);

        if (!batchId || Number.isNaN(newStock) || Number.isNaN(newPrice)) {
            toast("Enter a valid Batch ID, stock quantity, and unit price.", "warning");
            return;
        }
        if (!confirm(`Apply alteration watermark to ${batchId}?\nNew Stock: ${newStock} units\nNew Price: RM ${newPrice.toFixed(2)}`)) {
            return;
        }

        const actor = currentUser.email || currentUser.uid;
        const ref = db.ref("products/" + batchId);

        ref.once("value").then((snap) => {
            if (!snap.exists()) throw new Error("Batch not found.");
            const cur = snap.val();
            return ref.update({
                stockCount: newStock,
                unitPrice: newPrice,
                isAltered: true,
                alterationCount: (cur.alterationCount || 0) + 1,
                lastAlteredBy: actor,
                lastAlteredTimestamp: new Date().toISOString()
            }).then(() => cur);
        }).then((cur) => {
            return pushAuditLog(db, {
                scannedBatch: batchId,
                medicationName: cur.productName || "",
                verificationStatus: "STATUS_ALTERED_WATERMARK",
                checkpointLocation: `Data Alteration Hub (${actor})`
            });
        }).then(() => {
            toast(`Alteration watermark applied to ${batchId}!`, "warning");
            loadProductForAlteration(batchId);
        }).catch((err) => toast("Alteration error: " + err.message, "error"));
    });

    document.getElementById("deleteAlterationBtn").addEventListener("click", () => {
        deleteBatchWithAudit(document.getElementById("editBatchId").value, "Data Alteration Hub");
    });

    // -------------------------------------------------------------------------
    // Embedded Scanner (Now checks Expiry + Logs to Audit Ledger + Manual Test)
    // -------------------------------------------------------------------------
    function handleEmbeddedScan(decodedText, fromCamera) {
        if (fromCamera && qrScannerInstance) {
            const inst = qrScannerInstance;
            qrScannerInstance = null;
            inst.clear().catch(() => {});
            document.getElementById("resetScanBtn").classList.remove("hidden");
        }

        const parsed = parseScanPayload(decodedText);
        if (!parsed.batchId) {
            isHandlingAdminScan = false;
            setAdminScannerStatus("⚠️ QR detected, but no Batch ID found inside.", "warn");
            toast("Invalid QR or Batch ID payload.", "warning");
            return;
        }

        setAdminScannerStatus(`⚡ Decoded "${parsed.batchId}" — checking Firebase...`, "busy");
        toast(`QR Detected: ${parsed.batchId}`, "info");

        db.ref("products/" + parsed.batchId).once("value").then((snap) => {
            const d = snap.val();
            const result = evaluateBatchRecord(parsed.batchId, d, parsed.sig);

            document.getElementById("scanPlaceholder").classList.add("hidden");
            document.getElementById("scanResultBody").classList.remove("hidden");

            const titleEl = document.getElementById("scanStatusTitle");
            const descEl = document.getElementById("scanStatusDesc");

            const map = {
                AUTHORIZED: ["✓ Crypto-Verified & Authentic", "text-xl font-bold text-emerald-400", "SHA-256 signature valid, batch authorized and unexpired."],
                RECALLED: ["🚨 CRITICAL: Batch Recalled", "text-xl font-bold text-rose-400", "Active safety recall — do not dispense or consume."],
                TAMPERED: ["⚠️ Fraud / Tampered Alert", "text-xl font-bold text-amber-400", result.signatureMismatch ? "SHA-256 cryptographic signature mismatch!" : "Batch flagged TAMPERED in registry."],
                EXPIRED: ["✕ Product Expired", "text-xl font-bold text-amber-400", `Batch expired on ${result.expiryStr}. Unsafe for dispensing.`],
                UNKNOWN: ["🚨 Unknown / Counterfeit Batch", "text-xl font-bold text-rose-400", "Batch not found in certified production ledger."]
            };

            const [t, cls, desc] = map[result.outcome] || map.UNKNOWN;
            titleEl.textContent = t;
            titleEl.className = cls;
            descEl.textContent = desc;

            document.getElementById("scanResBatch").textContent = parsed.batchId;
            document.getElementById("scanResName").textContent = d ? (d.productName || "N/A") : "N/A";
            document.getElementById("scanResGtin").textContent = d ? (d.gtinCode || "N/A") : "N/A";
            document.getElementById("scanResExpiry").textContent = result.expiryStr;

            setAdminScannerStatus(`✓ Verified ${parsed.batchId} (${result.outcome})`, "ready");
            const resultCardEl = document.getElementById("scanResultCard");
            if (resultCardEl) resultCardEl.scrollIntoView({ behavior: "smooth", block: "nearest" });

            const actor = (auth.currentUser && auth.currentUser.email) || "Admin";
            pushAuditLog(db, {
                scannedBatch: parsed.batchId,
                medicationName: d ? (d.productName || "") : "",
                verificationStatus: result.logStatus,
                checkpointLocation: `Admin Scanner (${actor})`
            });
        }).catch((err) => {
            isHandlingAdminScan = false;
            setAdminScannerStatus("Scan lookup error: " + err.message, "error");
            toast("Scan lookup error: " + err.message, "error");
        });
    }

    document.getElementById("resetScanBtn").addEventListener("click", () => {
        document.getElementById("resetScanBtn").classList.add("hidden");
        document.getElementById("scanResultBody").classList.add("hidden");
        document.getElementById("scanPlaceholder").classList.remove("hidden");
        stopEmbeddedScanner();
        startEmbeddedScanner();
    });

    const adminQrFileInput = document.getElementById("adminQrFileInput");
    if (adminQrFileInput) {
        adminQrFileInput.addEventListener("change", (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            setAdminScannerStatus("🖼️ Decoding uploaded QR image...", "busy");
            decodeQrImageFile(file)
                .then((decodedText) => {
                    handleEmbeddedScan(decodedText, false);
                })
                .catch(() => {
                    if (typeof Html5Qrcode === "undefined") {
                        setAdminScannerStatus("⚠️ No readable QR code found in image.", "warn");
                        toast("Could not decode QR from that image.", "warning");
                        return;
                    }
                    const fileScanner = new Html5Qrcode("adminQrFileDecodeHost");
                    fileScanner.scanFile(file, false)
                        .then((decodedText) => {
                            fileScanner.clear();
                            handleEmbeddedScan(decodedText, false);
                        })
                        .catch(() => {
                            try { fileScanner.clear(); } catch (_) {}
                            setAdminScannerStatus("⚠️ No readable QR code found in image.", "warn");
                            toast("Could not decode QR from that image. Try a clearer crop.", "warning");
                        });
                })
                .finally(() => {
                    adminQrFileInput.value = "";
                });
        });
    }

    const adminManualVerifyBtn = document.getElementById("adminManualVerifyBtn");
    const adminManualInput = document.getElementById("adminManualPayloadInput");
    if (adminManualVerifyBtn && adminManualInput) {
        adminManualVerifyBtn.addEventListener("click", () => {
            const val = adminManualInput.value.trim();
            if (!val) return toast("Enter a Batch ID or QR payload.", "warning");
            handleEmbeddedScan(val, false);
        });
        adminManualInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                adminManualVerifyBtn.click();
            }
        });
    }

    // -------------------------------------------------------------------------
    // Embedded Audit Ledger (Search, Filter Pills, Altered Watermark, KPIs)
    // -------------------------------------------------------------------------
    function renderAuditLogs() {
        const tbody = document.getElementById("logTableBody");
        if (!tbody) return;
        tbody.innerHTML = "";
        latestAuditExportRows = [];

        let total = 0;
        let success = 0;
        let blocked = 0;
        let fraud = 0;
        let visible = 0;

        const searchQ = (document.getElementById("adminLogSearch")?.value || "").trim().toLowerCase();
        const altOnly = Boolean(document.getElementById("adminLogAlteredOnly")?.checked);

        cachedLogs.forEach((log) => {
            total++;
            const bId = log.scannedBatch || log.batchId || "Unknown";
            const medLabel = log.medicationName ? ` (${log.medicationName})` : "";
            const loc = log.checkpointLocation || "Checkpoint";
            const dt = log.eventTime ? new Date(log.eventTime).toLocaleString() : "N/A";
            const info = classifyAuditStatus(log.verificationStatus);

            if (info.bucket === "success") success++;
            else if (info.bucket === "fraud") fraud++;
            else if (info.bucket === "blocked") blocked++;

            const liveProd = latestProductsCache[bId];
            const isAltered = Boolean(liveProd && liveProd.isAltered === true);
            const altCount = (liveProd && liveProd.alterationCount) || 1;

            latestAuditExportRows.push([dt, bId + medLabel, isAltered ? `YES (x${altCount})` : "NO", loc, info.label]);

            if (activeLogFilter !== "ALL" && info.bucket !== activeLogFilter) return;
            if (altOnly && !isAltered) return;
            if (searchQ && !`${bId} ${medLabel} ${loc} ${info.label}`.toLowerCase().includes(searchQ)) return;

            visible++;
            const tr = document.createElement("tr");
            tr.className = "hover:bg-slate-500/5 transition";

            const tdTime = document.createElement("td");
            tdTime.className = "p-3.5 font-mono text-xs pims-muted whitespace-nowrap";
            tdTime.textContent = dt;

            const tdBatch = document.createElement("td");
            tdBatch.className = "p-3.5 font-semibold";
            tdBatch.textContent = bId + medLabel;
            if (isAltered) {
                const wm = document.createElement("span");
                wm.className = "ml-2 px-1.5 py-0.5 text-[10px] font-bold rounded bg-amber-500/20 text-amber-400 border border-amber-500/40";
                wm.textContent = `⚠️×${altCount}`;
                tdBatch.appendChild(wm);
            }

            const tdLoc = document.createElement("td");
            tdLoc.className = "p-3.5 pims-muted text-xs";
            tdLoc.textContent = loc;

            const tdStatus = document.createElement("td");
            tdStatus.className = "p-3.5";
            const pill = document.createElement("span");
            pill.className = `px-2.5 py-0.5 text-xs rounded-full whitespace-nowrap ${info.badgeClass}`;
            pill.textContent = info.label;
            tdStatus.appendChild(pill);

            tr.appendChild(tdTime);
            tr.appendChild(tdBatch);
            tr.appendChild(tdLoc);
            tr.appendChild(tdStatus);
            tbody.appendChild(tr);
        });

        if (visible === 0) {
            tbody.innerHTML = '<tr><td colspan="4" class="p-6 text-center pims-muted italic">No matching audit logs found.</td></tr>';
        }

        document.getElementById("countTotal").textContent = total;
        document.getElementById("countSuccess").textContent = success;
        document.getElementById("countBlocked").textContent = blocked;
        document.getElementById("countFraud").textContent = fraud;
    }

    document.querySelectorAll(".admin-log-flt").forEach((btn) => {
        btn.addEventListener("click", () => {
            activeLogFilter = btn.dataset.logFlt;
            document.querySelectorAll(".admin-log-flt").forEach((b) => {
                b.className = b.dataset.logFlt === activeLogFilter
                    ? "admin-log-flt px-2.5 py-1 rounded bg-emerald-600 text-white font-semibold cursor-pointer"
                    : "admin-log-flt px-2.5 py-1 rounded border border-[var(--border-subtle)] pims-muted cursor-pointer";
            });
            renderAuditLogs();
        });
    });

    const adminLogSearch = document.getElementById("adminLogSearch");
    const adminLogAlteredOnly = document.getElementById("adminLogAlteredOnly");
    if (adminLogSearch) adminLogSearch.addEventListener("input", renderAuditLogs);
    if (adminLogAlteredOnly) adminLogAlteredOnly.addEventListener("change", renderAuditLogs);

    // -------------------------------------------------------------------------
    // CSV Exports (Inventory CSV & Audit Logs CSV)
    // -------------------------------------------------------------------------
    function exportInventoryCsv() {
        const rows = Object.keys(latestProductsCache).map((id) => {
            const p = latestProductsCache[id] || {};
            return [
                id,
                p.productName || "",
                p.gtinCode || "",
                p.supplierName || "",
                getExpiryString(p),
                p.stockCount ?? 0,
                p.unitPrice !== undefined ? Number(p.unitPrice).toFixed(2) : "0.00",
                p.safetyStatus || "AUTHORIZED",
                p.isAltered ? `YES (x${p.alterationCount || 1})` : "NO",
                p.lastModifiedBy || ""
            ];
        });
        downloadCsv(
            `pims_inventory_${new Date().toISOString().slice(0, 10)}.csv`,
            ["Batch ID", "Medication Name", "GTIN", "Supplier", "Expiry Date", "Stock", "Unit Price (RM)", "Safety Status", "Altered", "Last Modified By"],
            rows
        );
    }

    function exportAuditCsv() {
        downloadCsv(
            `pims_audit_logs_${new Date().toISOString().slice(0, 10)}.csv`,
            ["Timestamp", "Batch ID", "Altered", "Checkpoint Location", "Verification Status"],
            latestAuditExportRows
        );
    }

    document.getElementById("exportCsvBtn").addEventListener("click", () => {
        if (activeView === "batches" || activeView === "studio") {
            exportInventoryCsv();
        } else {
            exportAuditCsv();
        }
    });

    const exportInvBtn = document.getElementById("exportInventoryCsvBtn");
    if (exportInvBtn) exportInvBtn.addEventListener("click", exportInventoryCsv);

    const exportLogsBtn = document.getElementById("exportLogsCsvBtn");
    if (exportLogsBtn) exportLogsBtn.addEventListener("click", exportAuditCsv);

    document.getElementById("clearLogsBtn").addEventListener("click", () => {
        requireAdminReauth("Permanently clear all Track & Trace scan audit logs.").then((approved) => {
            if (!approved) return;
            db.ref("scan_logs").remove()
                .then(() => toast("Audit logs cleared.", "info"))
                .catch((err) => toast("Error clearing logs: " + err.message, "error"));
        });
    });

    // -------------------------------------------------------------------------
    // In-App Staff & Admin Manager (Secondary Firebase Auth App)
    // -------------------------------------------------------------------------
    function renderStaffTable(staffMap) {
        const tbody = document.getElementById("staffTableBody");
        const countBadge = document.getElementById("staffCountBadge");
        if (!tbody) return;
        tbody.innerHTML = "";

        const uids = Object.keys(staffMap || {});
        if (countBadge) countBadge.textContent = `${uids.length} ${uids.length === 1 ? "User" : "Users"}`;

        if (!uids.length) {
            tbody.innerHTML = '<tr><td colspan="4" class="p-6 text-center pims-muted italic">No staff accounts found.</td></tr>';
            return;
        }

        const myUid = auth.currentUser ? auth.currentUser.uid : "";

        uids.forEach((uid) => {
            const u = staffMap[uid] || {};
            const email = u.email || "Unknown Email";
            const displayName = u.displayName || email.split("@")[0];
            const role = String(u.role || "REVOKED").toUpperCase();
            const isSelf = uid === myUid;

            const tr = document.createElement("tr");
            tr.className = "hover:bg-slate-500/5 transition";

            // Col 1: Name & Email
            const tdUser = document.createElement("td");
            tdUser.className = "p-3.5";
            const nameEl = document.createElement("div");
            nameEl.className = "font-semibold flex items-center gap-1.5";
            nameEl.textContent = displayName;
            if (isSelf) {
                const youPill = document.createElement("span");
                youPill.className = "px-1.5 py-0.5 text-[10px] rounded bg-blue-950 text-blue-300 border border-blue-800/60";
                youPill.textContent = "YOU";
                nameEl.appendChild(youPill);
            }
            const emailEl = document.createElement("div");
            emailEl.className = "text-xs font-mono pims-muted";
            emailEl.textContent = email;
            tdUser.appendChild(nameEl);
            tdUser.appendChild(emailEl);

            // Col 2: Role Badge
            const tdRole = document.createElement("td");
            tdRole.className = "p-3.5";
            const roleBadge = document.createElement("span");
            roleBadge.className = role === "ADMIN"
                ? "px-2.5 py-0.5 text-xs font-bold rounded-full bg-emerald-950 text-emerald-300 border border-emerald-700"
                : "px-2.5 py-0.5 text-xs font-bold rounded-full bg-rose-950 text-rose-300 border border-rose-700";
            roleBadge.textContent = role;
            tdRole.appendChild(roleBadge);

            // Col 3: Metadata
            const tdMeta = document.createElement("td");
            tdMeta.className = "p-3.5 text-xs pims-muted";
            const createdStr = u.createdAt ? new Date(u.createdAt).toLocaleDateString() : "Existing";
            const byStr = u.createdBy ? `by ${u.createdBy}` : `UID: ${uid.slice(0, 8)}...`;
            tdMeta.textContent = `${createdStr} • ${byStr}`;

            // Col 4: Role Action Buttons
            const tdAct = document.createElement("td");
            tdAct.className = "p-3.5 text-right whitespace-nowrap space-x-1.5";

            if (isSelf) {
                const lockNote = document.createElement("span");
                lockNote.className = "text-[11px] pims-muted italic";
                lockNote.textContent = "Active session";
                tdAct.appendChild(lockNote);
            } else {
                const toggleBtn = document.createElement("button");
                toggleBtn.type = "button";
                const willGrant = role !== "ADMIN";
                toggleBtn.className = willGrant
                    ? "px-2.5 py-1 text-xs font-semibold rounded bg-emerald-950/80 text-emerald-300 border border-emerald-700/70 hover:bg-emerald-900 cursor-pointer"
                    : "px-2.5 py-1 text-xs font-semibold rounded bg-amber-950/80 text-amber-300 border border-amber-700/70 hover:bg-amber-900 cursor-pointer";
                toggleBtn.textContent = willGrant ? "✅ Grant Admin" : "⛔ Revoke";
                toggleBtn.addEventListener("click", () => {
                    const nextRole = willGrant ? "ADMIN" : "REVOKED";
                    requireAdminReauth(`Change ${email}'s clearance role to ${nextRole}.`).then((approved) => {
                        if (!approved) return;
                        const actor = (auth.currentUser && auth.currentUser.email) || "Admin";
                        db.ref("users/" + uid).update({
                            role: nextRole,
                            updatedBy: actor,
                            updatedAt: new Date().toISOString()
                        }).then(() => {
                            return pushAuditLog(db, {
                                scannedBatch: email,
                                verificationStatus: `STATUS_STAFF_${nextRole}`,
                                checkpointLocation: `Staff Manager (${actor})`
                            });
                        }).then(() => {
                            toast(`${email} role set to ${nextRole}`, willGrant ? "success" : "warning");
                        }).catch((err) => toast("Role update error: " + err.message, "error"));
                    });
                });

                const delBtn = document.createElement("button");
                delBtn.type = "button";
                delBtn.className = "px-2.5 py-1 text-xs font-semibold rounded bg-rose-950/90 text-rose-300 border border-rose-700/70 hover:bg-rose-900 cursor-pointer";
                delBtn.textContent = "🗑️";
                delBtn.title = "Remove Staff Profile from Database";
                delBtn.addEventListener("click", () => {
                    requireAdminReauth(`Remove ${email} from the authorized PIMS staff directory.`).then((approved) => {
                        if (!approved) return;
                        const actor = (auth.currentUser && auth.currentUser.email) || "Admin";
                        db.ref("users/" + uid).remove()
                            .then(() => pushAuditLog(db, {
                                scannedBatch: email,
                                verificationStatus: "DELETED_BY_ADMIN",
                                checkpointLocation: `Staff Manager (${actor})`
                            }))
                            .then(() => toast(`Removed ${email} from staff directory.`, "info"))
                            .catch((err) => toast("Remove error: " + err.message, "error"));
                    });
                });

                tdAct.appendChild(toggleBtn);
                tdAct.appendChild(delBtn);
            }

            tr.appendChild(tdUser);
            tr.appendChild(tdRole);
            tr.appendChild(tdMeta);
            tr.appendChild(tdAct);
            tbody.appendChild(tr);
        });
    }

    const createStaffForm = document.getElementById("createStaffForm");
    if (createStaffForm) {
        createStaffForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const currentUser = auth.currentUser;
            if (!currentUser || !isAdmin()) return;

            const name = document.getElementById("staffNameInput").value.trim();
            const email = document.getElementById("staffEmailInput").value.trim();
            const password = document.getElementById("staffPasswordInput").value;
            const role = document.getElementById("staffRoleSelect").value || "ADMIN";
            const btn = document.getElementById("createStaffBtn");

            if (!name || !email || password.length < 6) {
                toast("Fill in Name, Email, and a Password of at least 6 characters.", "warning");
                return;
            }

            requireAdminReauth(`Provision new ${role} staff account for ${email}.`).then((approved) => {
                if (!approved) return;

                btn.disabled = true;
                btn.textContent = "Provisioning Account...";

                const secondaryApp = firebase.apps.find((a) => a.name === "PIMS_AdminCreator")
                    || firebase.initializeApp(window.PIMS_FIREBASE.config, "PIMS_AdminCreator");
                const secondaryAuth = secondaryApp.auth();
                const actor = currentUser.email || currentUser.uid;

                secondaryAuth.createUserWithEmailAndPassword(email, password)
                    .then((cred) => {
                        const newUid = cred.user.uid;
                        const profile = {
                            displayName: name,
                            email: email,
                            role: role,
                            createdBy: actor,
                            createdAt: new Date().toISOString()
                        };
                        return db.ref("users/" + newUid).set(profile)
                            .then(() => secondaryAuth.signOut())
                            .then(() => {
                                cachedStaffMap[newUid] = profile;
                                renderStaffTable(cachedStaffMap);
                                return pushAuditLog(db, {
                                    scannedBatch: email,
                                    verificationStatus: `STATUS_STAFF_CREATED_${role}`,
                                    checkpointLocation: `Staff Manager (${actor})`
                                });
                            });
                    })
                    .then(() => {
                        createStaffForm.reset();
                        toast(`Created ${role} account for ${email}!`, "success");
                    })
                    .catch((err) => {
                        secondaryAuth.signOut().catch(() => {});
                        toast("Account creation failed: " + err.message, "error");
                    })
                    .finally(() => {
                        btn.disabled = false;
                        btn.textContent = "➕ Create Staff Account";
                    });
            });
        });
    }

    // -------------------------------------------------------------------------
    // Executive Analytics (Chart.js) & Smart FEFO Atomic Dispensing
    // -------------------------------------------------------------------------
    function getChartPalette() {
        const isLight = document.documentElement.getAttribute("data-theme") === "light";
        return {
            text: isLight ? "#334155" : "#cbd5e1",
            grid: isLight ? "rgba(148, 163, 184, 0.25)" : "rgba(51, 65, 85, 0.45)"
        };
    }

    function renderAnalyticsCharts() {
        if (typeof Chart === "undefined") return;
        const palette = getChartPalette();

        // 1. Scan Outcomes Breakdown (Doughnut)
        let authentic = 0;
        let blocked = 0;
        let fraud = 0;
        let adminOps = 0;
        cachedLogs.forEach((log) => {
            const info = classifyAuditStatus(log.verificationStatus);
            if (info.bucket === "success") authentic++;
            else if (info.bucket === "blocked") blocked++;
            else if (info.bucket === "fraud") fraud++;
            else adminOps++;
        });

        const scanCanvas = document.getElementById("chartScanOutcomes");
        if (scanCanvas) {
            const dataArr = [authentic, blocked, fraud, adminOps];
            if (chartScanOutcomes) chartScanOutcomes.destroy();
            chartScanOutcomes = new Chart(scanCanvas, {
                type: "doughnut",
                data: {
                    labels: ["Authentic", "Recalled / Expired", "Fraud / Unauth", "Admin / Stock Ops"],
                    datasets: [{
                        data: dataArr.some((v) => v > 0) ? dataArr : [1, 0, 0, 0],
                        backgroundColor: ["#10b981", "#f59e0b", "#f43f5e", "#3b82f6"],
                        borderWidth: 0
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    cutout: "62%",
                    plugins: {
                        legend: {
                            position: "bottom",
                            labels: { color: palette.text, boxWidth: 10, font: { size: 11 } }
                        }
                    }
                }
            });
        }

        // 2. Inventory Expiry Horizon (Bar)
        let expPast = 0;
        let exp30 = 0;
        let exp90 = 0;
        let expSafe = 0;
        Object.keys(latestProductsCache).forEach((id) => {
            const info = evaluateExpiry(getExpiryString(latestProductsCache[id]));
            if (!info.isValid) return;
            if (info.daysRemaining < 0) expPast++;
            else if (info.daysRemaining <= 30) exp30++;
            else if (info.daysRemaining <= 90) exp90++;
            else expSafe++;
        });

        const expCanvas = document.getElementById("chartExpiryHorizon");
        if (expCanvas) {
            if (chartExpiryHorizon) chartExpiryHorizon.destroy();
            chartExpiryHorizon = new Chart(expCanvas, {
                type: "bar",
                data: {
                    labels: ["Expired", "≤ 30 Days", "31–90 Days", "> 90 Days"],
                    datasets: [{
                        label: "Batches",
                        data: [expPast, exp30, exp90, expSafe],
                        backgroundColor: ["#f43f5e", "#f59e0b", "#38bdf8", "#10b981"],
                        borderRadius: 6
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { display: false } },
                    scales: {
                        x: { ticks: { color: palette.text, font: { size: 11 } }, grid: { display: false } },
                        y: { beginAtZero: true, ticks: { stepSize: 1, color: palette.text }, grid: { color: palette.grid } }
                    }
                }
            });
        }

        // 3. Top 6 Stock Value Batches (Horizontal Bar)
        const ranked = Object.keys(latestProductsCache)
            .map((id) => {
                const p = latestProductsCache[id] || {};
                const val = Number(p.stockCount || 0) * Number(p.unitPrice || 0);
                return { label: `${id} (${(p.productName || "").slice(0, 12)})`, value: Number.isNaN(val) ? 0 : Number(val.toFixed(2)) };
            })
            .sort((a, b) => b.value - a.value)
            .slice(0, 6);

        const valCanvas = document.getElementById("chartTopValue");
        if (valCanvas) {
            if (chartTopValue) chartTopValue.destroy();
            chartTopValue = new Chart(valCanvas, {
                type: "bar",
                data: {
                    labels: ranked.length ? ranked.map((r) => r.label) : ["No Batches"],
                    datasets: [{
                        label: "Value (RM)",
                        data: ranked.length ? ranked.map((r) => r.value) : [0],
                        backgroundColor: "#6366f1",
                        borderRadius: 6
                    }]
                },
                options: {
                    indexAxis: "y",
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { display: false } },
                    scales: {
                        x: { beginAtZero: true, ticks: { color: palette.text, font: { size: 10 } }, grid: { color: palette.grid } },
                        y: { ticks: { color: palette.text, font: { size: 10 } }, grid: { display: false } }
                    }
                }
            });
        }
    }

    function renderFefoStockHistory() {
        const tbody = document.getElementById("fefoHistoryBody");
        if (!tbody) return;
        const stockLogs = cachedLogs.filter((l) => {
            const st = String(l.verificationStatus || "").toUpperCase();
            return st.includes("DISPENSED") || st.includes("RESTOCKED");
        });

        const countEl = document.getElementById("anDispenseCount");
        if (countEl) countEl.textContent = String(stockLogs.length);

        tbody.innerHTML = "";
        if (!stockLogs.length) {
            tbody.innerHTML = '<tr><td class="p-5 text-center pims-muted italic">No stock movements logged yet.</td></tr>';
            return;
        }

        stockLogs.slice(0, 15).forEach((log) => {
            const isDispense = String(log.verificationStatus || "").toUpperCase().includes("DISPENSED");
            const tr = document.createElement("tr");
            tr.className = "hover:bg-slate-500/5";
            const td = document.createElement("td");
            td.className = "p-3.5 space-y-1";

            const top = document.createElement("div");
            top.className = "flex items-center justify-between gap-2";
            const badge = document.createElement("span");
            badge.className = isDispense
                ? "px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-950 text-teal-300 border border-teal-700"
                : "px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-950 text-indigo-300 border border-indigo-700";
            badge.textContent = isDispense
                ? `💊 -${log.quantityDelta || "?"} units`
                : `📦 +${log.quantityDelta || "?"} units`;

            const timeSpan = document.createElement("span");
            timeSpan.className = "text-[10px] font-mono pims-muted";
            timeSpan.textContent = log.eventTime ? new Date(log.eventTime).toLocaleTimeString() : "";
            top.appendChild(badge);
            top.appendChild(timeSpan);

            const mid = document.createElement("div");
            mid.className = "font-semibold";
            mid.textContent = `${log.scannedBatch || "Batch"}${log.medicationName ? " • " + log.medicationName : ""}`;

            const sub = document.createElement("div");
            sub.className = "text-[11px] pims-muted";
            sub.textContent = log.checkpointLocation || "";

            td.appendChild(top);
            td.appendChild(mid);
            td.appendChild(sub);
            tr.appendChild(td);
            tbody.appendChild(tr);
        });
    }

    function populateFefoMedications() {
        const medSelect = document.getElementById("fefoMedSelect");
        if (!medSelect) return;
        const prev = medSelect.value;

        const medNames = Array.from(new Set(
            Object.keys(latestProductsCache)
                .map((id) => (latestProductsCache[id] && latestProductsCache[id].productName ? latestProductsCache[id].productName.trim() : ""))
                .filter(Boolean)
        )).sort((a, b) => a.localeCompare(b));

        medSelect.innerHTML = '<option value="">-- Select Medication --</option>';
        medNames.forEach((name) => {
            const opt = document.createElement("option");
            opt.value = name;
            opt.textContent = name;
            if (name === prev) opt.selected = true;
            medSelect.appendChild(opt);
        });

        updateFefoRecommendation();
    }

    function updateFefoRecommendation() {
        const medSelect = document.getElementById("fefoMedSelect");
        const modeSelect = document.getElementById("fefoModeSelect");
        const batchSelect = document.getElementById("fefoBatchOverride");
        const recCard = document.getElementById("fefoRecommendationCard");
        if (!medSelect || !batchSelect || !recCard) return;

        const medName = medSelect.value;
        const mode = modeSelect ? modeSelect.value : "DISPENSE";
        batchSelect.innerHTML = "";

        if (!medName) {
            batchSelect.innerHTML = '<option value="">-- Auto-selected --</option>';
            recCard.innerHTML = '<div class="font-semibold pims-muted">Select a medication above to compute the optimal FEFO batch recommendation.</div>';
            return;
        }

        const matching = Object.keys(latestProductsCache)
            .map((id) => {
                const p = latestProductsCache[id] || {};
                const expStr = getExpiryString(p);
                return {
                    id,
                    p,
                    expStr,
                    expInfo: evaluateExpiry(expStr),
                    status: String(p.safetyStatus || "AUTHORIZED").toUpperCase(),
                    stock: Number(p.stockCount || 0)
                };
            })
            .filter((item) => (item.p.productName || "").trim() === medName);

        const skippedUnsafe = matching.filter((m) => m.status !== "AUTHORIZED" || m.expInfo.isExpired);
        const eligible = matching
            .filter((m) => {
                if (mode === "DISPENSE") {
                    return m.status === "AUTHORIZED" && !m.expInfo.isExpired && m.stock > 0;
                }
                return m.status === "AUTHORIZED" && !m.expInfo.isExpired;
            })
            .sort((a, b) => {
                const da = a.expInfo.isValid ? a.expInfo.daysRemaining : 999999;
                const dbVal = b.expInfo.isValid ? b.expInfo.daysRemaining : 999999;
                return da - dbVal;
            });

        if (!eligible.length) {
            batchSelect.innerHTML = '<option value="">No safe batch available</option>';
            recCard.innerHTML =
                `<div class="font-bold text-rose-400">🚨 No Safe Authorized Batch Available for "${medName}"</div>` +
                `<div class="pims-muted mt-1">${skippedUnsafe.length} batch(es) blocked due to RECALLED, TAMPERED, or EXPIRED status (or 0 stock).</div>`;
            return;
        }

        eligible.forEach((item, idx) => {
            const opt = document.createElement("option");
            opt.value = item.id;
            const daysTxt = item.expInfo.isValid ? `${item.expInfo.daysRemaining}d` : "N/A";
            opt.textContent = `${idx === 0 ? "★ FEFO: " : ""}${item.id} (Exp ${item.expStr} • ${daysTxt} • ${item.stock}u)`;
            batchSelect.appendChild(opt);
        });

        const best = eligible[0];
        const daysLabel = best.expInfo.isValid ? `${best.expInfo.daysRemaining} days remaining` : "No expiry date";
        const skipNote = skippedUnsafe.length
            ? `<div class="text-amber-400 mt-1">🛡️ Safety Filter: Automatically excluded ${skippedUnsafe.length} unsafe batch(es) (${skippedUnsafe.map((s) => `${s.id}:${s.expInfo.isExpired ? "EXPIRED" : s.status}`).join(", ")}).</div>`
            : "";

        recCard.innerHTML =
            `<div class="font-bold text-emerald-400">★ FEFO Recommended Batch: <span class="font-mono">${best.id}</span></div>` +
            `<div class="pims-muted">Earliest safe expiry: <strong>${best.expStr}</strong> (${daysLabel}) • Available Stock: <strong>${best.stock} units</strong> • Unit Price: <strong>RM ${Number(best.p.unitPrice || 0).toFixed(2)}</strong></div>` +
            skipNote;
    }

    function renderAnalyticsDashboard() {
        let totalUnits = 0;
        let totalValue = 0;
        Object.keys(latestProductsCache).forEach((id) => {
            const p = latestProductsCache[id] || {};
            const s = Number(p.stockCount || 0);
            const pr = Number(p.unitPrice || 0);
            if (!Number.isNaN(s)) totalUnits += s;
            if (!Number.isNaN(s) && !Number.isNaN(pr)) totalValue += s * pr;
        });

        let authScans = 0;
        let verifyScans = 0;
        cachedLogs.forEach((l) => {
            const info = classifyAuditStatus(l.verificationStatus);
            if (info.bucket === "success" || info.bucket === "blocked" || info.bucket === "fraud") {
                verifyScans++;
                if (info.bucket === "success") authScans++;
            }
        });

        const setEl = (id, v) => {
            const el = document.getElementById(id);
            if (el) el.textContent = v;
        };
        setEl("anTotalUnits", totalUnits.toLocaleString());
        setEl("anTotalValue", `RM ${totalValue.toFixed(2)}`);
        setEl("anAuthRate", verifyScans > 0 ? `${Math.round((authScans / verifyScans) * 100)}%` : "—");

        populateFefoMedications();
        renderFefoStockHistory();
        if (activeView === "analytics") {
            renderAnalyticsCharts();
        }
    }

    const fefoMedSelect = document.getElementById("fefoMedSelect");
    const fefoModeSelect = document.getElementById("fefoModeSelect");
    if (fefoMedSelect) fefoMedSelect.addEventListener("change", updateFefoRecommendation);
    if (fefoModeSelect) fefoModeSelect.addEventListener("change", updateFefoRecommendation);

    const fefoForm = document.getElementById("fefoForm");
    if (fefoForm) {
        fefoForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const currentUser = auth.currentUser;
            if (!currentUser || !isAdmin()) return;

            const batchId = sanitizeKey(document.getElementById("fefoBatchOverride").value);
            const mode = document.getElementById("fefoModeSelect").value || "DISPENSE";
            const qty = parseInt(document.getElementById("fefoQtyInput").value, 10);
            const note = (document.getElementById("fefoNoteInput").value || "").trim();
            const submitBtn = document.getElementById("fefoSubmitBtn");

            if (!batchId || Number.isNaN(qty) || qty <= 0) {
                toast("Select a valid safe batch and quantity ≥ 1.", "warning");
                return;
            }

            const actor = currentUser.email || currentUser.uid;
            let abortReason = "";
            let medNameSnapshot = "";
            let beforeStock = 0;
            let afterStock = 0;

            submitBtn.disabled = true;
            submitBtn.textContent = "Committing Atomic Transaction...";

            // Atomic Firebase RTDB transaction() prevents concurrent stock & recall race conditions (Thesis Section 5.2.1)
            db.ref("products/" + batchId).transaction((current) => {
                if (!current) {
                    abortReason = "Batch no longer exists in database.";
                    return;
                }
                const st = String(current.safetyStatus || "AUTHORIZED").toUpperCase();
                if (st !== "AUTHORIZED") {
                    abortReason = `Race-condition shield: Batch is ${st} — transaction aborted!`;
                    return;
                }
                const expInfo = evaluateExpiry(getExpiryString(current));
                if (expInfo.isExpired) {
                    abortReason = "Safety shield: Batch is EXPIRED — transaction aborted!";
                    return;
                }

                const curStock = Number(current.stockCount || 0);
                beforeStock = curStock;
                medNameSnapshot = current.productName || batchId;

                if (mode === "DISPENSE") {
                    if (curStock < qty) {
                        abortReason = `Insufficient stock (only ${curStock} units left).`;
                        return;
                    }
                    afterStock = curStock - qty;
                } else {
                    afterStock = curStock + qty;
                }

                current.stockCount = afterStock;
                current.lastModifiedBy = actor;
                current.lastStockTransactionAt = new Date().toISOString();
                return current;
            }, (err, committed) => {
                submitBtn.disabled = false;
                submitBtn.textContent = "⚡ Execute Atomic FEFO Transaction";

                if (err) {
                    toast("Transaction failed: " + err.message, "error");
                    return;
                }
                if (!committed) {
                    toast(abortReason || "Transaction aborted due to safety constraint.", "error");
                    return;
                }

                const locLabel = `${mode === "DISPENSE" ? "FEFO Dispense" : "Stock-In Restock"} (${beforeStock}→${afterStock})${note ? " • " + note : ""} • ${actor}`;
                pushAuditLog(db, {
                    scannedBatch: batchId,
                    medicationName: medNameSnapshot,
                    verificationStatus: mode === "DISPENSE" ? "DISPENSED_FEFO" : "RESTOCKED",
                    checkpointLocation: locLabel,
                    extra: { quantityDelta: qty, stockBefore: beforeStock, stockAfter: afterStock }
                });

                toast(
                    mode === "DISPENSE"
                        ? `Dispensed ${qty} units of ${medNameSnapshot} (${batchId}). Remaining: ${afterStock}`
                        : `Restocked +${qty} units into ${batchId}. New Stock: ${afterStock}`,
                    "success"
                );
                document.getElementById("fefoQtyInput").value = "1";
                document.getElementById("fefoNoteInput").value = "";
            });
        });
    }

    // Re-render chart colors cleanly when Dark/Light theme toggles
    const themeToggleBtnRef = document.getElementById("themeToggleBtn");
    if (themeToggleBtnRef) {
        themeToggleBtnRef.addEventListener("click", () => {
            if (activeView === "analytics") {
                setTimeout(renderAnalyticsCharts, 40);
            }
        });
    }

    // -------------------------------------------------------------------------
    // Firebase Real-Time Listeners (Started ONLY after Admin auth passes)
    // -------------------------------------------------------------------------
    function startRealtimeListeners() {
        if (listenersStarted) return;
        listenersStarted = true;

        db.ref("products").on("value", (snap) => {
            latestProductsCache = snap.val() || {};
            renderBatchesTable(latestProductsCache);
            renderAuditLogs();
            renderAnalyticsDashboard();
        }, (err) => toast("Products sync error: " + err.message, "error"));

        db.ref("scan_logs").on("value", (snap) => {
            const data = snap.val();
            cachedLogs = data ? Object.keys(data).map((k) => data[k]).reverse() : [];
            renderAuditLogs();
            renderAnalyticsDashboard();
        }, (err) => toast("Logs sync error: " + err.message, "error"));

        db.ref("users").on("value", (snap) => {
            const warnEl = document.getElementById("staffRulesWarning");
            if (warnEl) warnEl.classList.add("hidden");
            cachedStaffMap = snap.val() || {};
            renderStaffTable(cachedStaffMap);
        }, () => {
            // Parent /users read rule not yet added — show helpful hint + current user's own node
            const warnEl = document.getElementById("staffRulesWarning");
            if (warnEl) warnEl.classList.remove("hidden");
            const me = auth.currentUser;
            if (me) {
                db.ref("users/" + me.uid).once("value").then((mySnap) => {
                    if (mySnap.exists()) {
                        cachedStaffMap = { [me.uid]: mySnap.val() };
                        renderStaffTable(cachedStaffMap);
                    }
                });
            }
        });
    }

    document.getElementById("logoutBtn").addEventListener("click", () => {
        stopEmbeddedScanner();
        auth.signOut().then(() => window.location.replace("login.html"));
    });

    auth.onAuthStateChanged((user) => {
        if (!user) {
            currentUserRole = null;
            window.location.replace("login.html");
            return;
        }
        const emailEl = document.getElementById("sidebarUserEmail");
        if (emailEl) emailEl.textContent = user.email || user.uid;

        db.ref("users/" + user.uid).once("value").then((snap) => {
            const u = snap.val();
            if (!u || u.role !== "ADMIN") {
                currentUserRole = u ? u.role : null;
                toast("Access Denied: Administrative Clearance Required.", "error");
                window.location.replace("patient.html");
                return;
            }
            currentUserRole = "ADMIN";
            const delAltBtn = document.getElementById("deleteAlterationBtn");
            if (delAltBtn) delAltBtn.classList.remove("hidden");
            startRealtimeListeners();
            resetIdleTimer();
        }).catch(() => {
            currentUserRole = null;
            window.location.replace("login.html");
        });
    });
})();
