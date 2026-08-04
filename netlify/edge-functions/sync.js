// netlify/edge-functions/sync.js
//
// Sauvegarde et récupère les discussions d'un utilisateur connecté avec
// Google, pour qu'elles soient les mêmes sur tous ses appareils.
// Le jeton Google (envoyé par le navigateur) est vérifié directement
// auprès de Google à chaque appel : personne ne peut usurper un compte.

import { getStore } from "@netlify/blobs";

const MAX_PAYLOAD_CHARS = 2_000_000; // ~2 Mo de discussions par utilisateur

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function verifyGoogleToken(token) {
  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`
  );
  if (!res.ok) return null;
  const payload = await res.json();

  const expectedClientId = Netlify.env.get("GOOGLE_CLIENT_ID");
  if (expectedClientId && payload.aud !== expectedClientId) return null;
  if (payload.email_verified !== "true" && payload.email_verified !== true) return null;

  return payload; // contient .sub (identifiant unique), .email, .name...
}

export default async (req, context) => {
  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return json({ error: "Non authentifié." }, 401);

  const payload = await verifyGoogleToken(token);
  if (!payload) return json({ error: "Session invalide ou expirée, reconnecte-toi." }, 401);

  const userId = payload.sub;
  const store = getStore("user-chats");

  if (req.method === "GET") {
    try {
      const data = await store.get(userId, { type: "json" });
      const unlimitedStore = getStore("unlimited-users");
      const unlimitedData = await unlimitedStore.get(payload.email.toLowerCase(), { type: "json" }).catch(() => null);
      const unlimited = unlimitedData && unlimitedData.expiresAt > Date.now() ? unlimitedData : null;
      return json({ chats: Array.isArray(data) ? data : [], unlimited });
    } catch {
      return json({ chats: [], unlimited: null });
    }
  }

  if (req.method === "POST") {
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Requête invalide." }, 400);
    }
    const chatsData = Array.isArray(body.chats) ? body.chats : [];
    const serialized = JSON.stringify(chatsData);
    if (serialized.length > MAX_PAYLOAD_CHARS) {
      return json({ error: "Trop de discussions à synchroniser." }, 413);
    }
    await store.set(userId, serialized);
    return json({ ok: true });
  }

  return json({ error: "Méthode non autorisée." }, 405);
};
