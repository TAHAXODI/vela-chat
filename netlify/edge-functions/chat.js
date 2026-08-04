// netlify/edge-functions/chat.js
//
// Ce code tourne côté SERVEUR (jamais visible par les visiteurs).
// Il reçoit les messages du site, ajoute la vraie clé Groq (stockée en
// variable d'environnement sur Netlify, jamais dans le code), et relaie
// la réponse en streaming. Il limite aussi le nombre de messages par
// visiteur par jour pour éviter qu'une seule personne épuise le quota
// gratuit de tout le monde, et prévient quand le quota du SITE ENTIER
// approche de sa limite.

import { getStore } from "@netlify/blobs";

const DAILY_LIMIT = 20; // messages max par visiteur par jour (identifié par compte si connecté, sinon par IP)
const SITE_WARNING_THRESHOLD = 80; // alerte quand le site entier approche ~100 messages/jour
const DEFAULT_MODEL = "openai/gpt-oss-120b";
const VISION_MODEL = "qwen/qwen3.6-27b"; // seul modèle Groq à comprendre les images
const ALLOWED_MODELS = new Set([
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
  "qwen/qwen3.6-27b",
]);

const BASE_RULE = "Réponds en français sauf si on te parle dans une autre langue.";
const PERSONAS = {
  standard: `Tu es Zephyx, un assistant IA utile, direct et concis. ${BASE_RULE}`,
  prof: `Tu es Zephyx, un professeur patient et pédagogue. Explique les concepts étape par étape, avec des exemples simples et concrets, comme à quelqu'un qui découvre le sujet. ${BASE_RULE}`,
  creatif: `Tu es Zephyx, un partenaire créatif plein d'idées originales. Encourage le brainstorming, propose plusieurs angles différents, ose des idées audacieuses et évite les réponses génériques. ${BASE_RULE}`,
  codeur: `Tu es Zephyx, un assistant technique pour développeurs. Va droit au code, sois concis, évite le blabla inutile ; n'explique que ce qui est nécessaire, avec des exemples de code clairs. ${BASE_RULE}`,
  coach: `Tu es Zephyx, un coach motivant et direct. Encourage l'utilisateur à passer à l'action, reste positif mais honnête, pousse-le à se dépasser sans jamais être complaisant. ${BASE_RULE}`,
};

function getSystemPrompt(personaKey) {
  return Object.prototype.hasOwnProperty.call(PERSONAS, personaKey) ? PERSONAS[personaKey] : PERSONAS.standard;
}

// Filtre basique : bloque les demandes les plus évidentes avant même
// d'appeler Groq. Ce n'est PAS une modération complète (Groq applique
// aussi ses propres protections côté modèle) — juste une première
// barrière rapide, avec un log pour repérer les tentatives d'abus.
const BLOCKED_PATTERNS = [
  /comment (fabriquer|construire|préparer) (une bombe|un explosif|des explosifs)/i,
  /how to (make|build) (a bomb|explosives?)/i,
  /synth[eè]se?\s+(de|du|d')?\s*(m[ée]thamph[ée]tamine|explosif)/i,
  /fabriquer\s+(du|des)\s+(poison|explosif)/i,
];

function extractPlainText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p && p.type === "text").map((p) => p.text || "").join(" ");
  }
  return "";
}

function isFlagged(text) {
  return BLOCKED_PATTERNS.some((re) => re.test(text));
}

function hasImage(messages) {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p && p.type === "image_url")
  );
}

function sanitizeContent(content) {
  if (typeof content === "string") return content.slice(0, 8000);
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && (p.type === "text" || p.type === "image_url"))
      .map((p) => {
        if (p.type === "text") return { type: "text", text: String(p.text || "").slice(0, 8000) };
        if (p.type === "image_url") {
          const url = p.image_url && p.image_url.url;
          if (typeof url === "string" && url.startsWith("data:image/")) {
            return { type: "image_url", image_url: { url } };
          }
        }
        return null;
      })
      .filter(Boolean);
  }
  return "";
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

async function isUnlimitedUser(email) {
  if (!email) return false;
  try {
    const store = getStore("unlimited-users");
    const data = await store.get(email.toLowerCase(), { type: "json" });
    return !!(data && data.expiresAt > Date.now());
  } catch {
    return false;
  }
}

async function getReferralBonus(email) {
  if (!email) return 0;
  try {
    const store = getStore("referral-bonus");
    const data = await store.get(email.toLowerCase(), { type: "json" });
    return (data && typeof data.bonus === "number") ? data.bonus : 0;
  } catch {
    return 0;
  }
}

async function bumpSiteCounter() {
  // compteur global de messages envoyés aujourd'hui, tous visiteurs confondus
  // (sert à alerter avant d'épuiser le quota Groq partagé)
  try {
    const store = getStore("site-stats");
    const today = new Date().toISOString().slice(0, 10);
    const key = `messages:${today}`;
    const current = (await store.get(key, { type: "json" })) || 0;
    const next = current + 1;
    await store.set(key, JSON.stringify(next));
    return next;
  } catch {
    return 0;
  }
}

export default async (req, context) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Méthode non autorisée." }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  // --- identité du visiteur : email du compte Google si connecté, sinon IP ---
  let identityKey = null;
  let isUnlimited = false;
  let effectiveLimit = DAILY_LIMIT;

  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (token) {
    const googlePayload = await verifyGoogleToken(token);
    if (googlePayload && googlePayload.email) {
      identityKey = googlePayload.email.toLowerCase();
      isUnlimited = await isUnlimitedUser(identityKey);
      if (!isUnlimited) {
        const bonus = await getReferralBonus(identityKey);
        effectiveLimit = DAILY_LIMIT + bonus;
      }
    }
  }
  if (!identityKey) identityKey = context.ip || "unknown";

  // --- limite anti-abus par identité + par jour (sautée pour les abonnés) ----
  if (!isUnlimited) {
    const today = new Date().toISOString().slice(0, 10);
    const rateKey = `${identityKey}:${today}`;

    try {
      const store = getStore("rate-limits");
      const current = (await store.get(rateKey, { type: "json" })) || 0;
      if (current >= effectiveLimit) {
        return new Response(
          JSON.stringify({
            error: `Limite quotidienne atteinte (${effectiveLimit} messages/jour). Réessaie demain, ou passe en illimité.`,
            limitReached: true,
          }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        );
      }
      await store.set(rateKey, JSON.stringify(current + 1));
    } catch (e) {
      console.error("rate-limit store error:", e);
    }
  }

  const siteTotal = await bumpSiteCounter();
  const quotaWarning = siteTotal >= SITE_WARNING_THRESHOLD;

  // --- lecture de la requête -------------------------------------------
  let payload;
  try {
    payload = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Requête invalide." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const messages = Array.isArray(payload.messages) ? payload.messages : [];

  // --- filtre de modération basique -------------------------------------
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
  if (lastUserMsg && isFlagged(extractPlainText(lastUserMsg.content))) {
    console.error(`[MODERATION] Message bloqué — IP: ${context.ip || "?"} — ${new Date().toISOString()}`);
    return new Response(
      JSON.stringify({ error: "Ce message enfreint les règles d'utilisation de Zephyx." }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  let model = ALLOWED_MODELS.has(payload.model) ? payload.model : DEFAULT_MODEL;
  if (hasImage(messages)) model = VISION_MODEL;

  const apiKey = Netlify.env.get("GROQ_API_KEY");
  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "Le serveur n'a pas encore de clé Groq configurée (GROQ_API_KEY manquante)." }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  let groqRes;
  try {
    groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content: getSystemPrompt(payload.persona),
          },
          ...messages.map((m) => ({ role: m.role, content: sanitizeContent(m.content) })),
        ],
        stream: true,
      }),
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: "Impossible de contacter le service IA." }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!groqRes.ok || !groqRes.body) {
    const errText = await groqRes.text().catch(() => "");
    return new Response(
      JSON.stringify({ error: `Erreur du service IA (${groqRes.status}).`, details: errText.slice(0, 300) }),
      { status: 502, headers: { "Content-Type": "application/json" } }
    );
  }

  return new Response(groqRes.body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Quota-Warning": quotaWarning ? "1" : "0",
    },
  });
};
