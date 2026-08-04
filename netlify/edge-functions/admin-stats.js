// netlify/edge-functions/admin-stats.js
//
// Statistiques simples pour surveiller l'usage du site : messages
// envoyés aujourd'hui (tous visiteurs), nombre d'abonnés illimités actifs.
// Protégé par le même mot de passe admin, avec anti-bruteforce.

import { getStore } from "@netlify/blobs";
import { checkBruteforce, registerFailedAttempt, clearAttempts } from "./lib/bruteforce.js";

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json" },
  });
}

export default async (req, context) => {
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  const ip = context.ip || "unknown";
  const blocked = await checkBruteforce(ip);
  if (blocked) return json({ error: "Trop de tentatives. Réessaie dans 15 minutes." }, 429);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Requête invalide." }, 400);
  }

  const adminSecret = Netlify.env.get("ADMIN_SECRET");
  if (!adminSecret || body.secret !== adminSecret) {
    await registerFailedAttempt(ip);
    return json({ error: "Mot de passe admin incorrect." }, 401);
  }
  await clearAttempts(ip);

  const today = new Date().toISOString().slice(0, 10);
  let messagesToday = 0;
  try {
    const siteStats = getStore("site-stats");
    messagesToday = (await siteStats.get(`messages:${today}`, { type: "json" })) || 0;
  } catch {}

  let activeSubscribers = 0;
  try {
    const unlimitedStore = getStore("unlimited-users");
    const list = await unlimitedStore.list();
    const now = Date.now();
    for (const item of list.blobs) {
      const data = await unlimitedStore.get(item.key, { type: "json" }).catch(() => null);
      if (data && data.expiresAt > now) activeSubscribers++;
    }
  } catch {}

  return json({ messagesToday, activeSubscribers, siteWarningThreshold: 80 });
};
