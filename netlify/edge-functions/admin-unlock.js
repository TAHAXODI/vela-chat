// netlify/edge-functions/admin-unlock.js
//
// Débloque un compte en accès illimité après un paiement CashPlus reçu et
// vérifié manuellement. Protégé par un mot de passe secret (ADMIN_SECRET),
// à définir dans les variables d'environnement Netlify. Sans ce mot de
// passe correct, personne ne peut débloquer un compte.

import { getStore } from "@netlify/blobs";
import { checkBruteforce, registerFailedAttempt, clearAttempts } from "./lib/bruteforce.js";

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json" },
  });
}

const DURATIONS_MS = {
  monthly: 30 * 24 * 60 * 60 * 1000,
  yearly: 365 * 24 * 60 * 60 * 1000,
};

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

  const email = (body.email || "").trim().toLowerCase();
  const plan = body.plan === "yearly" ? "yearly" : "monthly";
  if (!email || !email.includes("@")) {
    return json({ error: "Email invalide." }, 400);
  }

  const store = getStore("unlimited-users");
  const existing = await store.get(email, { type: "json" }).catch(() => null);
  const now = Date.now();
  // si un abonnement est encore actif, on prolonge à partir de sa date de fin
  const base = existing && existing.expiresAt > now ? existing.expiresAt : now;
  const expiresAt = base + DURATIONS_MS[plan];

  await store.set(email, JSON.stringify({ plan, expiresAt, grantedAt: now }));

  return json({ ok: true, email, plan, expiresAt: new Date(expiresAt).toISOString() });
};
