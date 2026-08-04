// netlify/edge-functions/_bruteforce.js
//
// Petit module partagé (pas une route à lui tout seul) qui bloque une IP
// après plusieurs mots de passe incorrects sur les endpoints admin.

import { getStore } from "@netlify/blobs";

const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000; // 15 minutes

export async function checkBruteforce(ip) {
  try {
    const store = getStore("admin-attempts");
    const data = await store.get(ip, { type: "json" });
    if (!data) return false;
    if (Date.now() - data.firstAttempt > WINDOW_MS) return false; // fenêtre expirée
    return data.count >= MAX_ATTEMPTS;
  } catch {
    return false;
  }
}

export async function registerFailedAttempt(ip) {
  try {
    const store = getStore("admin-attempts");
    const data = await store.get(ip, { type: "json" });
    const now = Date.now();
    if (!data || now - data.firstAttempt > WINDOW_MS) {
      await store.set(ip, JSON.stringify({ count: 1, firstAttempt: now }));
    } else {
      await store.set(ip, JSON.stringify({ count: data.count + 1, firstAttempt: data.firstAttempt }));
    }
  } catch {}
}

export async function clearAttempts(ip) {
  try {
    const store = getStore("admin-attempts");
    await store.delete(ip);
  } catch {}
}
