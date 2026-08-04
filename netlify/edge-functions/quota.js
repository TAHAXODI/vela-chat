// netlify/edge-functions/quota.js
//
// Renvoie combien de messages il reste au visiteur pour aujourd'hui,
// sans en consommer un (contrairement à /api/chat). Utilisé pour afficher
// un compteur dans l'interface.

import { getStore } from "@netlify/blobs";

const DAILY_LIMIT = 20;

function json(obj) {
  return new Response(JSON.stringify(obj), {
    headers: { "Content-Type": "application/json" },
  });
}

async function verifyGoogleToken(token) {
  try {
    const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`);
    if (!res.ok) return null;
    const payload = await res.json();
    const expectedClientId = Netlify.env.get("GOOGLE_CLIENT_ID");
    if (expectedClientId && payload.aud !== expectedClientId) return null;
    return payload;
  } catch {
    return null;
  }
}

export default async (req, context) => {
  let identityKey = null;
  let isUnlimited = false;
  let effectiveLimit = DAILY_LIMIT;

  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;

  if (token) {
    const payload = await verifyGoogleToken(token);
    if (payload && payload.email) {
      identityKey = payload.email.toLowerCase();
      try {
        const unlimitedStore = getStore("unlimited-users");
        const unlimitedData = await unlimitedStore.get(identityKey, { type: "json" });
        isUnlimited = !!(unlimitedData && unlimitedData.expiresAt > Date.now());
      } catch {}
      if (!isUnlimited) {
        try {
          const bonusStore = getStore("referral-bonus");
          const bonusData = await bonusStore.get(identityKey, { type: "json" });
          effectiveLimit = DAILY_LIMIT + ((bonusData && bonusData.bonus) || 0);
        } catch {}
      }
    }
  }
  if (!identityKey) identityKey = context.ip || "unknown";

  if (isUnlimited) {
    return json({ unlimited: true, remaining: null, limit: null });
  }

  try {
    const today = new Date().toISOString().slice(0, 10);
    const store = getStore("rate-limits");
    const current = (await store.get(`${identityKey}:${today}`, { type: "json" })) || 0;
    return json({ unlimited: false, remaining: Math.max(0, effectiveLimit - current), limit: effectiveLimit });
  } catch {
    return json({ unlimited: false, remaining: effectiveLimit, limit: effectiveLimit });
  }
};
