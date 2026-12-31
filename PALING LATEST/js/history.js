/**
 * PIMS — Standalone Track & Trace Audit Ledger Controller (history.html)
 */
(function () {
    "use strict";

    const { db, auth } = window.PIMS_FIREBASE;
    const {
        initThemeToggle,
        classifyAuditStatus,
        downloadCsv,
        enableBfcacheReload,
        toast
    } = window.PIMS;

    initThemeToggle("themeToggleBtn");
    enableBfcacheReload();

    let latestExportRows = [];
    let cachedLogs = [];
    let cachedProducts = {};
    let activeLogFilter = "ALL";
    let listenersInitialized = false;

    const logTableBody = document.getElementById("logTableBody");
    const logSearchInput = document.getElementById("logSearchInput");
    const logAlteredOnly = document.getElementById("logAlteredOnly");

    function updateCounters(total, success, blocked, fraud) {
        document.getElementById("countTotal").textContent = total;
        document.getElementById("countSuccess").textContent = success;
        document.getElementById("countBlocked").textContent = blocked;
        document.getElementById("countFraud").textContent = fraud;
    }

    function renderAuditTable() {
        if (!logTableBody) return;
        logTableBody.innerHTML = "";
        latestExportRows = [];

        let total = 0;
        let success = 0;
        let blocked = 0;
        let fraud = 0;
        let visibleCount = 0;

        const searchQ = (logSearchInput.value || "").trim().toLowerCase();
        const altOnly = logAlteredOnly.checked;

        cachedLogs.forEach((log) => {
            total++;
            const matchBatchId = log.scannedBatch || log.batchId || "Unknown";
            const medLabel = log.medicationName ? ` (${log.medicationName})` : "";
            const locationLabel = log.checkpointLocation || "Unknown Facility";
            const dbStatus = log.verificationStatus || "UNKNOWN";
            const formattedDate = log.eventTime ? new Date(log.eventTime).toLocaleString() : "N/A";
            const info = classifyAuditStatus(dbStatus);

            if (info.bucket === "success") success++;
            else if (info.bucket === "fraud") fraud++;
            else if (info.bucket === "blocked") blocked++;

            const liveProductData = cachedProducts[matchBatchId];
            const isAltered = Boolean(liveProductData && liveProductData.isAltered === true);
            const altCount = (liveProductData && liveProductData.alterationCount) || 1;

            latestExportRows.push([
                formattedDate,
                matchBatchId + medLabel,
                isAltered ? `YES (x${altCount})` : "NO",
                locationLabel,
                info.label
            ]);

            if (activeLogFilter !== "ALL" && info.bucket !== activeLogFilter) return;
            if (altOnly && !isAltered) return;
            if (searchQ && !`${matchBatchId} ${medLabel} ${locationLabel} ${info.label}`.toLowerCase().includes(searchQ)) return;

            visibleCount++;
            const tr = document.createElement("tr");
            tr.className = "hover:bg-slate-500/5 transition";

            const tdTime = document.createElement("td");
            tdTime.className = "p-4 font-mono text-xs pims-muted whitespace-nowrap";
            tdTime.textContent = formattedDate;

            const tdBatch = document.createElement("td");
            tdBatch.className = "p-4 font-semibold";
            tdBatch.textContent = matchBatchId + medLabel;
            if (isAltered) {
                const badge = document.createElement("span");
                badge.className = "ml-2 px-1.5 py-0.5 text-[10px] font-bold rounded bg-amber-500/20 text-amber-400 border border-amber-500/40";
                badge.textContent = `⚠️ ALTERED ×${altCount}`;
                tdBatch.appendChild(badge);
            }

            const tdLoc = document.createElement("td");
            tdLoc.className = "p-4 text-sm";
            tdLoc.textContent = locationLabel;

            const tdStatus = document.createElement("td");
            tdStatus.className = "p-4";
            const spanStatus = document.createElement("span");
            spanStatus.className = `px-2.5 py-1 text-xs rounded-full font-medium whitespace-nowrap ${info.badgeClass}`;
            spanStatus.textContent = info.label;
            tdStatus.appendChild(spanStatus);

            tr.appendChild(tdTime);
            tr.appendChild(tdBatch);
            tr.appendChild(tdLoc);
            tr.appendChild(tdStatus);
            logTableBody.appendChild(tr);
        });

        if (visibleCount === 0) {
            logTableBody.innerHTML = '<tr><td colspan="4" class="p-8 text-center pims-muted italic">No matching audit log entries found.</td></tr>';
        }

        updateCounters(total, success, blocked, fraud);
    }

    function startRealtimeListeners() {
        if (listenersInitialized) return;
        listenersInitialized = true;

        db.ref("products").on("value", (snap) => {
            cachedProducts = snap.val() || {};
            renderAuditTable();
        });

        db.ref("scan_logs").on("value", (snapshot) => {
            const data = snapshot.val();
            cachedLogs = data ? Object.keys(data).map((k) => data[k]).reverse() : [];
            renderAuditTable();
        }, (err) => {
            toast("Error streaming audit logs: " + err.message, "error");
        });
    }

    // Auth & Admin role guard BEFORE attaching DB listeners
    auth.onAuthStateChanged((user) => {
        if (!user) {
            window.location.replace("login.html");
            return;
        }
        db.ref("users/" + user.uid).once("value").then((snap) => {
            const u = snap.val();
            if (!u || u.role !== "ADMIN") {
                toast("Access Denied: Administrative clearance required.", "error");
                window.location.replace("login.html");
                return;
            }
            startRealtimeListeners();
        }).catch(() => {
            window.location.replace("login.html");
        });
    });

    document.querySelectorAll(".log-flt").forEach((btn) => {
        btn.addEventListener("click", () => {
            activeLogFilter = btn.dataset.logFlt;
            document.querySelectorAll(".log-flt").forEach((b) => {
                b.className = b.dataset.logFlt === activeLogFilter
                    ? "log-flt px-2.5 py-1 rounded bg-emerald-600 text-white font-semibold cursor-pointer"
                    : "log-flt px-2.5 py-1 rounded border border-[var(--border-subtle)] pims-muted cursor-pointer";
            });
            renderAuditTable();
        });
    });

    logSearchInput.addEventListener("input", renderAuditTable);
    logAlteredOnly.addEventListener("change", renderAuditTable);

    document.getElementById("exportCsvBtn").addEventListener("click", () => {
        const headers = ["Timestamp", "Batch ID", "Watermark Altered", "Checkpoint Location", "Verification Status"];
        downloadCsv(`pims_audit_logs_${new Date().toISOString().slice(0, 10)}.csv`, headers, latestExportRows);
    });

    document.getElementById("clearLogsBtn").addEventListener("click", () => {
        if (confirm("Are you sure you want to permanently clear all audit log records?")) {
            db.ref("scan_logs").remove()
                .then(() => toast("All audit logs cleared.", "info"))
                .catch((err) => toast("Could not clear logs: " + err.message, "error"));
        }
    });

    document.getElementById("logoutBtn").addEventListener("click", () => {
        auth.signOut()
            .then(() => window.location.replace("login.html"))
            .catch((err) => toast("Sign out error: " + err.message, "error"));
    });
})();
