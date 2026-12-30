/**
 * PIMS — Admin Security Gate Controller (login.html)
 */
(function () {
    "use strict";

    const { db, auth } = window.PIMS_FIREBASE;
    const { initThemeToggle, toast } = window.PIMS;

    initThemeToggle("themeToggleBtn");

    const form = document.getElementById("loginForm");
    const emailInput = document.getElementById("emailInput");
    const passwordInput = document.getElementById("passwordInput");
    const submitBtn = document.getElementById("loginSubmitBtn");
    const errorBox = document.getElementById("loginErrorBox");

    function showError(msg) {
        if (!errorBox) return;
        errorBox.textContent = msg;
        errorBox.classList.remove("hidden");
    }

    function clearError() {
        if (!errorBox) return;
        errorBox.textContent = "";
        errorBox.classList.add("hidden");
    }

    function setLoading(loading) {
        if (!submitBtn) return;
        submitBtn.disabled = loading;
        submitBtn.textContent = loading ? "Authenticating..." : "Authenticate Account";
        submitBtn.classList.toggle("opacity-70", loading);
    }

    // Redirect already-authenticated admins automatically
    auth.onAuthStateChanged((user) => {
        if (!user) return;
        db.ref("users/" + user.uid).once("value").then((snap) => {
            const profile = snap.val();
            if (profile && profile.role === "ADMIN") {
                window.location.replace("admin.html");
            }
        }).catch(() => {});
    });

    form.addEventListener("submit", (e) => {
        e.preventDefault();
        clearError();

        const email = emailInput.value.trim();
        const password = passwordInput.value;

        if (!email || !password) {
            showError("Please enter both your staff email and password.");
            return;
        }

        setLoading(true);

        auth.setPersistence(firebase.auth.Auth.Persistence.SESSION)
            .then(() => auth.signInWithEmailAndPassword(email, password))
            .then((userCredential) => {
                const user = userCredential.user;
                return db.ref("users/" + user.uid).once("value").then((snapshot) => {
                    const userData = snapshot.val();
                    if (!userData) {
                        // Only bootstrap admin profile automatically for authorized UniMAP domain
                        const isUniMapStaff = (user.email || "").toLowerCase().endsWith("@unimap.edu.my");
                        if (!isUniMapStaff) {
                            return false;
                        }
                        return db.ref("users/" + user.uid).set({
                            email: user.email,
                            role: "ADMIN",
                            createdAt: new Date().toISOString()
                        }).then(() => true);
                    }
                    return userData.role === "ADMIN";
                });
            })
            .then((isAdmin) => {
                if (isAdmin) {
                    toast("Authenticated! Opening Pharmacist Dashboard...", "success");
                    window.location.replace("admin.html");
                } else {
                    return auth.signOut().then(() => {
                        setLoading(false);
                        showError("Access Forbidden: Your account does not have administrator clearance.");
                    });
                }
            })
            .catch((error) => {
                setLoading(false);
                showError("Authentication Refused: " + error.message);
            });
    });
})();
