// netlify/edge-functions/referral.js
//
// Quand quelqu'un se connecte via le lien de parrainage d'un ami, les
// deux reçoivent un bonus de messages par jour. Chaque email ne peut
// déclencher qu'un seul parrainage (pas d'abus en se reconnectant
// plusieurs fois).

import { getStore } from "@netlify/blobs";

const BONUS_PER_REFERRAL = 10;
const MAX_BONUS = 100; // plafond raisonnable

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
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

async function addBonus(store, email, amount) {
  const key = email.toLowerCase();
  const existing = await store.get(key, { type: "json" }).catch(() => null);
  const current = (existing && existing.bonus) || 0;
  const next = Math.min(MAX_BONUS, current + amount);
  await store.set(key, JSON.stringify({ bonus: next }));
  return next;
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return json({ error: "Non authentifié." }, 401);

  const payload = await verifyGoogleToken(token);
  if (!payload || !payload.email) return json({ error: "Session invalide." }, 401);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Requête invalide." }, 400);
  }

  const referredEmail = payload.email.toLowerCase();
  const referrerEmail = (body.referrerEmail || "").trim().toLowerCase();

  if (!referrerEmail || !referrerEmail.includes("@")) {
    return json({ error: "Lien de parrainage invalide." }, 400);
  }
  if (referrerEmail === referredEmail) {
    return json({ error: "Tu ne peux pas te parrainer toi-même." }, 400);
  }

  const referredStore = getStore("referred-users");
  const already = await referredStore.get(referredEmail, { type: "json" }).catch(() => null);
  if (already) {
    return json({ error: "Ce compte a déjà utilisé un lien de parrainage." }, 409);
  }

  const bonusStore = getStore("referral-bonus");
  const referrerBonus = await addBonus(bonusStore, referrerEmail, BONUS_PER_REFERRAL);
  const referredBonus = await addBonus(bonusStore, referredEmail, BONUS_PER_REFERRAL);
  await referredStore.set(referredEmail, JSON.stringify({ referredBy: referrerEmail, at: Date.now() }));

  return json({ ok: true, yourBonus: referredBonus });
};
