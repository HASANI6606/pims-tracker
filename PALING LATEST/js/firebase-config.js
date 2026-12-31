/**
 * PIMS — Shared Firebase Configuration & Initialization
 * Single source of truth used across all PIMS pages.
 */
(function (global) {
    "use strict";

    const firebaseConfig = {
        apiKey: "AIzaSyBEC4xARqZ0CZSNLhlVLjid8UxuyY3E5KI",
        authDomain: "pims-pharmaceutical.firebaseapp.com",
        databaseURL: "https://pims-pharmaceutical-default-rtdb.asia-southeast1.firebasedatabase.app",
        projectId: "pims-pharmaceutical",
        storageBucket: "pims-pharmaceutical.firebasestorage.app",
        messagingSenderId: "996269903404",
        appId: "1:996269903404:web:9d257e2644f1a571ea4b89",
        measurementId: "G-1BR530YXWK"
    };

    if (typeof firebase === "undefined") {
        console.error("Firebase SDK not loaded before firebase-config.js");
        return;
    }

    if (!firebase.apps.length) {
        firebase.initializeApp(firebaseConfig);
    }

    global.PIMS_FIREBASE = {
        config: firebaseConfig,
        app: firebase.app(),
        db: firebase.database(),
        auth: typeof firebase.auth === "function" ? firebase.auth() : null
    };
})(window);
