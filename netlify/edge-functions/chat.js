// netlify/edge-functions/chat.js
//
// Ce code tourne côté SERVEUR (jamais visible par les visiteurs).
// Il reçoit les messages du site, ajoute la vraie clé Groq (stockée en
// variable d'environnement sur Netlify, jamais dans le code), et relaie
// la réponse en streaming. Il limite aussi le nombre de messages par
// visiteur par jour pour éviter qu'une seule personne épuise le quota
// gratuit de tout le monde.

import { getStore } from "@netlify/blobs";

const DAILY_LIMIT = 30; // messages max par visiteur par jour
const DEFAULT_MODEL = "openai/gpt-oss-120b";
const VISION_MODEL = "qwen/qwen3.6-27b"; // seul modèle Groq à comprendre les images
const ALLOWED_MODELS = new Set([
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
  "qwen/qwen3.6-27b",
]);

function hasImage(messages) {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p && p.type === "image_url")
  );
}

function sanitizeContent(content) {
  // texte simple
  if (typeof content === "string") return content.slice(0, 8000);

  // contenu multimodal : [{type:"text",...}, {type:"image_url",...}]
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

export default async (req, context) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Méthode non autorisée." }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  // --- limite anti-abus par IP + par jour -----------------------------
  const ip = context.ip || "unknown";
  const today = new Date().toISOString().slice(0, 10);
  const rateKey = `${ip}:${today}`;

  try {
    const store = getStore("rate-limits");
    const current = (await store.get(rateKey, { type: "json" })) || 0;
    if (current >= DAILY_LIMIT) {
      return new Response(
        JSON.stringify({
          error: `Limite quotidienne atteinte (${DAILY_LIMIT} messages/jour par visiteur). Réessaie demain.`,
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    }
    await store.set(rateKey, JSON.stringify(current + 1));
  } catch (e) {
    // si le compteur échoue pour une raison quelconque, on laisse passer
    // plutôt que de casser le chat pour tout le monde
    console.error("rate-limit store error:", e);
  }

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
  let model = ALLOWED_MODELS.has(payload.model) ? payload.model : DEFAULT_MODEL;
  if (hasImage(messages)) model = VISION_MODEL; // seul ce modèle sait "voir"

  const apiKey = Netlify.env.get("GROQ_API_KEY");
  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "Le serveur n'a pas encore de clé Groq configurée (GROQ_API_KEY manquante)." }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  // --- appel à Groq, on relaie le flux tel quel -------------------------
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
            content:
              "Tu es Zephyx, un assistant IA utile, direct et concis. Réponds en français sauf si on te parle dans une autre langue.",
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
    },
  });
};
