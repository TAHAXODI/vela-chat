// app.js — Zephyx
// La clé Groq reste cachée côté serveur (/api/chat). Ce fichier gère :
// discussions, envoi de texte/images/documents, génération d'images
// (Pollinations, gratuit), et export des réponses en .txt/.pdf.

const $ = (sel) => document.querySelector(sel);

const Store = {
  getSettings() {
    return JSON.parse(localStorage.getItem("zephyx_settings") || "{}");
  },
  setSettings(s) {
    localStorage.setItem("zephyx_settings", JSON.stringify(s));
  },
  getChats() {
    return JSON.parse(localStorage.getItem("zephyx_chats") || "[]");
  },
  setChats(chatsToSave) {
    localStorage.setItem("zephyx_chats", JSON.stringify(chatsToSave));
    syncPush();
  },
};

let chats = Store.getChats();
let currentChatId = null;
let isStreaming = false;
let currentAbortController = null;
// À remplacer par ton propre Client ID Google (gratuit, voir instructions) :
const GOOGLE_CLIENT_ID = "1685497546-js4l2fu547q32u4bln5hlgd3dlcedr0c.apps.googleusercontent.com";

let imageGenMode = false;
let pendingAttachment = null; // { type: "image", dataUrl, name } | { type: "doc", text, name }
let recognition = null;
let isListening = false;
let finalTranscript = "";
let unlimitedStatus = null; // { plan, expiresAt } si abonné, sinon null

const MODELS = {
  "openai/gpt-oss-120b": "GPT-OSS 120B",
  "openai/gpt-oss-20b": "GPT-OSS 20B",
  "qwen/qwen3.6-27b": "Qwen 3.6 27B (vision)",
};
const DEFAULT_TEXT_DISCLAIMER = "Zephyx peut se tromper. Vérifie les infos importantes. Limité à 20 messages/jour par visiteur.";
const IMAGE_MODE_DISCLAIMER = "Mode génération d'image (gratuit, via Pollinations.ai). Décris ce que tu veux voir.";

function init() {
  if (chats.length === 0) createNewChat();
  else currentChatId = chats[0].id;
  renderChatList();
  renderMessages();
  updateModelLabel();
  bindEvents();
  autoResizeInput();
  applyTheme();
  initGoogleAuth();
  syncPull().then(handleReferralIfAny);
  refreshQuota();
}

function createNewChat() {
  const chat = { id: Date.now().toString(), title: "Nouvelle discussion", messages: [] };
  chats.unshift(chat);
  Store.setChats(chats);
  currentChatId = chat.id;
}

function getCurrentChat() {
  return chats.find((c) => c.id === currentChatId);
}

function renderChatList() {
  const list = $("#chatList");
  const query = ($("#chatSearch").value || "").trim().toLowerCase();
  list.innerHTML = "";

  const sorted = chats
    .filter((c) => !query || c.title.toLowerCase().includes(query))
    .slice()
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));

  sorted.forEach((chat) => {
    const item = document.createElement("div");
    item.className = "chat-item" + (chat.id === currentChatId ? " active" : "") + (chat.pinned ? " pinned" : "");
    item.innerHTML = `
      <span class="title">${escapeHtml(chat.title)}</span>
      <span class="chat-item-actions">
        <button class="chat-item-icon" data-act="pin" title="${chat.pinned ? "Désépingler" : "Épingler"}">📌</button>
        <button class="chat-item-icon" data-act="rename" title="Renommer">✏️</button>
        <button class="chat-item-icon" data-act="delete" title="Supprimer">✕</button>
      </span>`;

    item.querySelector(".title").addEventListener("click", () => {
      currentChatId = chat.id;
      renderChatList();
      renderMessages();
      closeSidebarMobile();
    });
    item.querySelector('[data-act="pin"]').addEventListener("click", (e) => {
      e.stopPropagation();
      chat.pinned = !chat.pinned;
      Store.setChats(chats);
      renderChatList();
    });
    item.querySelector('[data-act="rename"]').addEventListener("click", (e) => {
      e.stopPropagation();
      const newTitle = prompt("Renommer la discussion :", chat.title);
      if (newTitle && newTitle.trim()) {
        chat.title = newTitle.trim().slice(0, 60);
        Store.setChats(chats);
        renderChatList();
      }
    });
    item.querySelector('[data-act="delete"]').addEventListener("click", (e) => {
      e.stopPropagation();
      chats = chats.filter((c) => c.id !== chat.id);
      Store.setChats(chats);
      if (currentChatId === chat.id) {
        if (chats.length === 0) createNewChat();
        else currentChatId = chats[0].id;
      }
      renderChatList();
      renderMessages();
    });
    list.appendChild(item);
  });
}

// ---------------------------------------------------------------
// RENDU DES MESSAGES
// ---------------------------------------------------------------
function renderMessages() {
  const chat = getCurrentChat();
  const wrap = $("#messages");
  const empty = $("#emptyState");
  wrap.innerHTML = "";

  if (!chat || chat.messages.length === 0) {
    empty.style.display = "flex";
    return;
  }
  empty.style.display = "none";
  chat.messages.forEach((m, i) => wrap.appendChild(buildMessageRow(m.role, m.content, m, i)));
  scrollToBottom();
}

function buildMessageRow(role, content, extra, index) {
  extra = extra || {};
  const row = document.createElement("div");
  row.className = "msg-row " + (role === "user" ? "user" : "ai");

  const avatar = document.createElement("div");
  avatar.className = "avatar " + (role === "user" ? "user" : "ai");
  avatar.textContent = role === "user" ? "Toi" : "Z";

  const bubble = document.createElement("div");
  bubble.className = "bubble";

  if (role === "user") {
    bubble.innerHTML = content ? escapeHtml(content) : "";
    if (extra.image) {
      const img = document.createElement("img");
      img.src = extra.image;
      img.className = "chat-image";
      bubble.appendChild(img);
    }
    if (extra.docName) {
      const chip = document.createElement("div");
      chip.className = "doc-chip";
      chip.textContent = "📄 " + extra.docName;
      bubble.appendChild(chip);
    }
    if (typeof index === "number" && content) {
      const editRow = document.createElement("div");
      editRow.className = "msg-icon-actions";
      const editBtn = iconBtn("edit", "Modifier ce message");
      editBtn.addEventListener("click", () => startEditMessage(bubble, index, content));
      editRow.appendChild(editBtn);
      bubble.appendChild(editRow);
    }
  } else if (extra.image) {
    const img = document.createElement("img");
    img.src = extra.image;
    img.className = "chat-image";
    bubble.appendChild(img);
    bubble.appendChild(buildMsgActions({ kind: "image", url: extra.image, prompt: extra.imagePrompt, index, rating: extra.rating }));
  } else {
    bubble.innerHTML = renderMarkdown(content);
    highlightCodeBlocks(bubble);
    if (content) bubble.appendChild(buildMsgActions({ kind: "text", text: content, index, rating: extra.rating }));
  }

  row.appendChild(avatar);
  row.appendChild(bubble);
  return row;
}

function renderMarkdown(text) {
  try {
    return marked.parse(text);
  } catch (e) {
    return escapeHtml(text);
  }
}

function highlightCodeBlocks(container) {
  if (!window.hljs) return;
  container.querySelectorAll("pre code").forEach((el) => {
    try {
      hljs.highlightElement(el);
    } catch (e) { /* langage non reconnu, on laisse le texte brut */ }
  });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function scrollToBottom() {
  const scroll = $("#chatScroll");
  scroll.scrollTop = scroll.scrollHeight;
}

// ---------------------------------------------------------------
// ENVOI D'UN MESSAGE TEXTE / IMAGE / DOCUMENT
// ---------------------------------------------------------------
async function sendMessage() {
  const input = $("#input");
  const text = input.value.trim();

  if (imageGenMode) {
    input.value = "";
    autoResizeInput();
    return sendImageGenRequest(text);
  }

  if (!text && !pendingAttachment) return;
  if (isStreaming) return;

  const chat = getCurrentChat();
  const msg = { role: "user", content: text };
  if (pendingAttachment && pendingAttachment.type === "image") {
    msg.image = pendingAttachment.dataUrl;
  }
  if (pendingAttachment && pendingAttachment.type === "doc") {
    msg.docName = pendingAttachment.name;
    msg.docText = pendingAttachment.text;
  }
  chat.messages.push(msg);
  if (chat.title === "Nouvelle discussion") {
    chat.title = (text || (pendingAttachment && pendingAttachment.name) || "Discussion").slice(0, 40);
  }
  Store.setChats(chats);

  pendingAttachment = null;
  renderAttachmentPreview();
  input.value = "";
  autoResizeInput();
  renderChatList();
  renderMessages();

  await runAssistantTurn(chat);
}

async function runAssistantTurn(chat) {
  const wrap = $("#messages");
  const typingRow = buildMessageRow("assistant", "");
  typingRow.querySelector(".bubble").innerHTML =
    '<div class="typing-dots"><span></span><span></span><span></span></div>';
  wrap.appendChild(typingRow);
  scrollToBottom();

  isStreaming = true;
  currentAbortController = new AbortController();
  setSendButtonMode("stop");

  try {
    let fullText = "";
    const bubble = typingRow.querySelector(".bubble");
    let firstChunk = true;

    const onChunk = (delta) => {
      if (firstChunk) {
        bubble.innerHTML = "";
        firstChunk = false;
      }
      fullText += delta;
      bubble.innerHTML = renderMarkdown(fullText);
      scrollToBottom();
    };

    await streamChat(chat.messages, onChunk, currentAbortController.signal);

    if (!fullText) fullText = "(réponse vide)";
    chat.messages.push({ role: "assistant", content: fullText });
    Store.setChats(chats);
    const newIndex = chat.messages.length - 1;
    bubble.innerHTML = renderMarkdown(fullText);
    highlightCodeBlocks(bubble);
    bubble.appendChild(buildMsgActions({ kind: "text", text: fullText, index: newIndex }));
    if (Store.getSettings().autoSpeak) speakText(fullText);
  } catch (err) {
    if (err.name === "AbortError") {
      // arrêté volontairement : on garde ce qui a déjà été affiché
      const bubble = typingRow.querySelector(".bubble");
      const partial = bubble.textContent.trim();
      if (partial) {
        chat.messages.push({ role: "assistant", content: partial });
        Store.setChats(chats);
        const newIndex = chat.messages.length - 1;
        bubble.appendChild(buildMsgActions({ kind: "text", text: partial, index: newIndex }));
      } else {
        typingRow.remove();
      }
    } else {
      typingRow.querySelector(".bubble").outerHTML =
        `<div class="error-bubble">${escapeHtml(err.message || String(err))}</div>`;
    }
  } finally {
    isStreaming = false;
    currentAbortController = null;
    setSendButtonMode("send");
    refreshQuota();
  }
}

// ---------------------------------------------------------------
// APPEL AU SERVEUR (texte + images, la clé reste côté Netlify)
// ---------------------------------------------------------------
function toApiMessage(m) {
  let text = m.content || "";
  if (m.docText) {
    text = `Voici le contenu du document "${m.docName}" :\n\n${m.docText}\n\n---\n\n${text}`;
  }
  if (m.image) {
    const parts = [];
    if (text) parts.push({ type: "text", text });
    parts.push({ type: "image_url", image_url: { url: m.image } });
    return { role: m.role, content: parts };
  }
  return { role: m.role, content: text };
}

async function streamChat(messages, onChunk, signal) {
  const settings = Store.getSettings();
  const model = settings.model || "openai/gpt-oss-120b";
  const recent = messages.slice(-20); // limite la taille de la requête sur les longues discussions

  const auth = Auth.get();
  const headers = { "Content-Type": "application/json" };
  if (auth && auth.idToken) headers["Authorization"] = `Bearer ${auth.idToken}`;

  const res = await fetch("/api/chat", {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      model,
      persona: settings.persona || "standard",
      messages: recent.map(toApiMessage),
    }),
  });

  if (!res.ok) {
    let msg = `Erreur serveur (${res.status}).`;
    try {
      const data = await res.json();
      if (data.error) msg = data.error;
    } catch {}
    throw new Error(msg);
  }

  if (res.headers.get("X-Quota-Warning") === "1") {
    $("#quotaWarningBanner").style.display = "flex";
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const json = JSON.parse(data);
        const delta = json.choices?.[0]?.delta?.content;
        if (delta) onChunk(delta);
      } catch (e) { /* ligne partielle */ }
    }
  }
}

// ---------------------------------------------------------------
// GENERATION D'IMAGES (Pollinations.ai — gratuit, sans clé)
// ---------------------------------------------------------------
async function sendImageGenRequest(prompt) {
  if (!prompt || isStreaming) return;
  const chat = getCurrentChat();
  chat.messages.push({ role: "user", content: prompt });
  if (chat.title === "Nouvelle discussion") chat.title = ("🎨 " + prompt).slice(0, 40);
  Store.setChats(chats);
  renderChatList();
  renderMessages();
  await generateImageTurn(chat, prompt);
}

async function generateImageTurn(chat, prompt) {
  const wrap = $("#messages");
  const typingRow = buildMessageRow("assistant", "");
  typingRow.querySelector(".bubble").innerHTML =
    '<div class="typing-dots"><span></span><span></span><span></span></div>';
  wrap.appendChild(typingRow);
  scrollToBottom();

  isStreaming = true;
  $("#sendBtn").disabled = true;

  const seed = Math.floor(Math.random() * 1e9);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&seed=${seed}&nologo=true`;

  const img = new Image();
  img.onload = () => {
    const bubble = typingRow.querySelector(".bubble");
    bubble.innerHTML = "";
    const imgEl = document.createElement("img");
    imgEl.src = url;
    imgEl.className = "chat-image";
    bubble.appendChild(imgEl);
    chat.messages.push({ role: "assistant", content: "", image: url, imagePrompt: prompt });
    Store.setChats(chats);
    const newIndex = chat.messages.length - 1;
    bubble.appendChild(buildMsgActions({ kind: "image", url, prompt, index: newIndex }));
    isStreaming = false;
    $("#sendBtn").disabled = false;
    scrollToBottom();
  };
  img.onerror = () => {
    typingRow.querySelector(".bubble").outerHTML =
      `<div class="error-bubble">Impossible de générer l'image. Réessaie avec une autre description.</div>`;
    isStreaming = false;
    $("#sendBtn").disabled = false;
  };
  img.src = url;
}

// ---------------------------------------------------------------
// REESSAYER UNE REPONSE
// ---------------------------------------------------------------
// ---------------------------------------------------------------
// MODIFIER UN MESSAGE ENVOYE ET REGENERER LA SUITE
// ---------------------------------------------------------------
function startEditMessage(bubble, index, originalContent) {
  bubble.innerHTML = "";

  const textarea = document.createElement("textarea");
  textarea.className = "edit-textarea";
  textarea.value = originalContent;
  bubble.appendChild(textarea);

  const actions = document.createElement("div");
  actions.className = "edit-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "msg-action-btn";
  cancelBtn.textContent = "Annuler";
  cancelBtn.addEventListener("click", () => renderMessages());

  const saveBtn = document.createElement("button");
  saveBtn.className = "msg-action-btn primary-action";
  saveBtn.textContent = "Enregistrer et régénérer";
  saveBtn.addEventListener("click", async () => {
    const newText = textarea.value.trim();
    if (!newText || isStreaming) return;
    const chat = getCurrentChat();
    chat.messages[index].content = newText;
    chat.messages = chat.messages.slice(0, index + 1); // tout ce qui suivait est régénéré
    Store.setChats(chats);
    renderMessages();
    await runAssistantTurn(chat);
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  bubble.appendChild(actions);
  textarea.focus();
  autoGrowTextarea(textarea);
  textarea.addEventListener("input", () => autoGrowTextarea(textarea));
}

function autoGrowTextarea(el) {
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
}

async function retryMessage(index) {
  if (isStreaming) return;
  const chat = getCurrentChat();
  const target = chat.messages[index];
  if (!target) return;
  const wasImageGen = !!target.image && !target.docName;
  const promptForImage = target.imagePrompt;

  chat.messages = chat.messages.slice(0, index);
  Store.setChats(chats);
  renderMessages();

  if (wasImageGen) {
    await generateImageTurn(chat, promptForImage);
  } else {
    await runAssistantTurn(chat);
  }
}

async function downloadRemoteFile(url, filename) {
  try {
    const res = await fetch(url);
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(objUrl);
  } catch (e) {
    window.open(url, "_blank");
  }
}

// ---------------------------------------------------------------
// BARRE D'ACTIONS SOUS CHAQUE MESSAGE (copier, pouces, réessayer, plus)
// ---------------------------------------------------------------
const ICONS = {
  copy: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><rect x="9" y="9" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M5 15V5a2 2 0 012-2h10" stroke="currentColor" stroke-width="1.6"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M4 12l5 5L20 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  up: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M7 11v9H4v-9h3zm0 0l4.5-8a1.5 1.5 0 012.7 1.1L13 10h5a2 2 0 012 2.3l-1.3 7A2 2 0 0116.7 21H7" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  down: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M7 13V4H4v9h3zm0 0l4.5 8a1.5 1.5 0 002.7-1.1L13 14h5a2 2 0 002-2.3l-1.3-7A2 2 0 0016.7 3H7" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  retry: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M4 12a8 8 0 0114-5.3M20 12a8 8 0 01-14 5.3M4 4v5h5M20 20v-5h-5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  more: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/></svg>',
  speaker: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M4 9v6h4l5 4V5L8 9H4z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M17 8a5 5 0 010 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  download: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M12 3v12m0 0l-4-4m4 4l4-4M5 19h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  edit: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none"><path d="M4 20h4L18.5 9.5a2.1 2.1 0 000-3L18 6a2.1 2.1 0 00-3 0L4.5 16.5V20z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
};

function iconBtn(iconKey, title) {
  const btn = document.createElement("button");
  btn.className = "icon-msg-btn";
  btn.title = title;
  btn.innerHTML = ICONS[iconKey];
  return btn;
}

function buildMsgActions(opts) {
  const row = document.createElement("div");
  row.className = "msg-icon-actions";

  if (opts.kind === "text") {
    const copyBtn = iconBtn("copy", "Copier");
    copyBtn.addEventListener("click", () => {
      navigator.clipboard.writeText(opts.text).then(() => {
        copyBtn.innerHTML = ICONS.check;
        setTimeout(() => (copyBtn.innerHTML = ICONS.copy), 1400);
      }).catch(() => downloadText("reponse.txt", opts.text));
    });
    row.appendChild(copyBtn);
  }

  const upBtn = iconBtn("up", "Bonne réponse");
  const downBtn = iconBtn("down", "Mauvaise réponse");
  if (opts.rating === "up") upBtn.classList.add("rated");
  if (opts.rating === "down") downBtn.classList.add("rated");
  const setRating = (value) => {
    const chat = getCurrentChat();
    if (chat && chat.messages[opts.index]) {
      chat.messages[opts.index].rating = chat.messages[opts.index].rating === value ? null : value;
      Store.setChats(chats);
      upBtn.classList.toggle("rated", chat.messages[opts.index].rating === "up");
      downBtn.classList.toggle("rated", chat.messages[opts.index].rating === "down");
    }
  };
  upBtn.addEventListener("click", () => setRating("up"));
  downBtn.addEventListener("click", () => setRating("down"));
  row.appendChild(upBtn);
  row.appendChild(downBtn);

  if (typeof opts.index === "number") {
    const retryBtn = iconBtn("retry", "Réessayer");
    retryBtn.addEventListener("click", () => retryMessage(opts.index));
    row.appendChild(retryBtn);
  }

  const moreBtn = iconBtn("more", "Plus d'options");
  moreBtn.addEventListener("click", (e) => openMoreMenu(e, opts));
  row.appendChild(moreBtn);

  return row;
}

function openMoreMenu(e, opts) {
  e.stopPropagation();
  document.querySelectorAll(".dropdown-backdrop, .more-menu").forEach((el) => el.remove());

  const backdrop = document.createElement("div");
  backdrop.className = "dropdown-backdrop open";
  const menu = document.createElement("div");
  menu.className = "model-dropdown more-menu";
  const rect = e.currentTarget.getBoundingClientRect();
  menu.style.position = "fixed";
  menu.style.top = rect.bottom + 6 + "px";
  menu.style.left = Math.max(8, rect.right - 190) + "px";

  function addOption(label, onClick) {
    const opt = document.createElement("div");
    opt.className = "model-option";
    opt.textContent = label;
    opt.addEventListener("click", () => {
      onClick();
      cleanup();
    });
    menu.appendChild(opt);
  }

  if (opts.kind === "text") {
    addOption("🔊 Écouter", () => speakText(opts.text));
    addOption("⬇ Exporter en .txt", () => downloadText("reponse.txt", opts.text));
    addOption("⬇ Exporter en .pdf", () => downloadPdf("reponse.pdf", opts.text));
  } else if (opts.kind === "image") {
    addOption("⬇ Télécharger l'image", () => {
      const filename = (opts.prompt || "image").slice(0, 30).replace(/[^a-z0-9]/gi, "_") + ".jpg";
      downloadRemoteFile(opts.url, filename);
    });
  }

  function cleanup() {
    backdrop.remove();
    menu.remove();
  }
  backdrop.addEventListener("click", cleanup);

  document.body.appendChild(backdrop);
  document.body.appendChild(menu);
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function downloadPdf(filename, text) {
  try {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();
    const marginX = 15, marginY = 20, maxWidth = 180, lineHeight = 7, pageBottom = 280;
    const lines = doc.splitTextToSize(text, maxWidth);
    let y = marginY;
    doc.setFontSize(11);
    lines.forEach((line) => {
      if (y > pageBottom) {
        doc.addPage();
        y = marginY;
      }
      doc.text(line, marginX, y);
      y += lineHeight;
    });
    doc.save(filename);
  } catch (e) {
    console.error(e);
    alert("Export PDF indisponible pour le moment.");
  }
}

// ---------------------------------------------------------------
// PIECES JOINTES : IMAGES ET DOCUMENTS
// ---------------------------------------------------------------
async function handleFileSelect(e) {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;

  if (file.type.startsWith("image/")) {
    try {
      const dataUrl = await fileToCompressedDataUrl(file);
      pendingAttachment = { type: "image", dataUrl, name: file.name };
      renderAttachmentPreview();
    } catch (err) {
      alert("Impossible de lire cette image.");
    }
    return;
  }

  showAttachmentLoading(file.name);
  try {
    const text = await extractTextFromFile(file);
    const trimmed = text.slice(0, 15000);
    pendingAttachment = { type: "doc", text: trimmed, name: file.name };
    renderAttachmentPreview();
  } catch (err) {
    pendingAttachment = null;
    renderAttachmentPreview();
    alert(err.message || "Impossible de lire ce document. Formats acceptés : PDF, Word (.docx), texte (.txt).");
  }
}

async function fileToCompressedDataUrl(file, maxDim, quality) {
  maxDim = maxDim || 1280;
  quality = quality || 0.82;
  const dataUrl = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = dataUrl;
  });
  let width = img.width, height = img.height;
  if (width > maxDim || height > maxDim) {
    const scale = maxDim / Math.max(width, height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, width, height);
  return canvas.toDataURL("image/jpeg", quality);
}

async function extractTextFromFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith(".txt") || file.type === "text/plain") {
    return await file.text();
  }
  if (name.endsWith(".pdf") || file.type === "application/pdf") {
    return await extractPdfText(file);
  }
  if (name.endsWith(".docx")) {
    return await extractDocxText(file);
  }
  throw new Error("Format non supporté (utilise .pdf, .docx ou .txt).");
}

async function extractPdfText(file) {
  if (!window.pdfjsLib) throw new Error("Lecteur PDF indisponible pour le moment.");
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  let text = "";
  const maxPages = Math.min(pdf.numPages, 30);
  for (let i = 1; i <= maxPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    text += content.items.map((it) => it.str).join(" ") + "\n\n";
  }
  return text;
}

async function extractDocxText(file) {
  if (!window.mammoth) throw new Error("Lecteur Word indisponible pour le moment.");
  const buf = await file.arrayBuffer();
  const result = await mammoth.extractRawText({ arrayBuffer: buf });
  return result.value;
}

function showAttachmentLoading(name) {
  const wrap = $("#attachmentPreview");
  wrap.style.display = "flex";
  wrap.innerHTML = `<div class="attachment-chip">⏳ Lecture de ${escapeHtml(name)}...</div>`;
}

function renderAttachmentPreview() {
  const wrap = $("#attachmentPreview");
  if (!pendingAttachment) {
    wrap.style.display = "none";
    wrap.innerHTML = "";
    return;
  }
  wrap.style.display = "flex";
  const chip = document.createElement("div");
  chip.className = "attachment-chip";
  if (pendingAttachment.type === "image") {
    chip.innerHTML = `<img src="${pendingAttachment.dataUrl}" /><span>${escapeHtml(pendingAttachment.name)}</span><span class="remove">✕</span>`;
  } else {
    chip.innerHTML = `<span>📄 ${escapeHtml(pendingAttachment.name)}</span><span class="remove">✕</span>`;
  }
  chip.querySelector(".remove").addEventListener("click", () => {
    pendingAttachment = null;
    renderAttachmentPreview();
  });
  wrap.innerHTML = "";
  wrap.appendChild(chip);
}

function toggleImageGenMode() {
  imageGenMode = !imageGenMode;
  $("#imageModeBtn").classList.toggle("active", imageGenMode);
  $("#input").placeholder = imageGenMode ? "Décris l'image à générer..." : "Écris un message...";
  $("#disclaimerText").textContent = imageGenMode ? IMAGE_MODE_DISCLAIMER : DEFAULT_TEXT_DISCLAIMER;
}

// ---------------------------------------------------------------
// DICTEE VOCALE (Web Speech API — gratuite, intégrée au navigateur)
// ---------------------------------------------------------------
function getSpeechRecognitionClass() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function toggleVoiceInput() {
  const SR = getSpeechRecognitionClass();
  if (!SR) {
    alert("La dictée vocale n'est pas supportée par ce navigateur. Essaie avec Chrome sur Android ou PC.");
    return;
  }

  if (isListening) {
    recognition.stop();
    return;
  }

  window.speechSynthesis && window.speechSynthesis.cancel(); // coupe une lecture en cours

  recognition = new SR();
  recognition.lang = "fr-FR";
  recognition.continuous = true;
  recognition.interimResults = true;
  finalTranscript = "";

  recognition.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      if (res.isFinal) finalTranscript += res[0].transcript + " ";
      else interim += res[0].transcript;
    }
    $("#input").value = (finalTranscript + interim).trim();
    autoResizeInput();
  };

  recognition.onerror = (e) => {
    isListening = false;
    $("#micBtn").classList.remove("listening");
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      alert("Le micro est bloqué. Autorise l'accès au micro pour ce site dans les réglages du navigateur.");
    }
  };

  recognition.onend = () => {
    isListening = false;
    $("#micBtn").classList.remove("listening");
  };

  recognition.start();
  isListening = true;
  $("#micBtn").classList.add("listening");
}

// ---------------------------------------------------------------
// LECTURE A VOIX HAUTE (SpeechSynthesis — gratuite, intégrée au navigateur)
// ---------------------------------------------------------------
function speakText(text) {
  if (!("speechSynthesis" in window)) {
    alert("La lecture à voix haute n'est pas supportée par ce navigateur.");
    return;
  }
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(stripMarkdownForSpeech(text));
  utter.lang = "fr-FR";
  window.speechSynthesis.speak(utter);
}

function stripMarkdownForSpeech(text) {
  return text
    .replace(/```[\s\S]*?```/g, " extrait de code ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/#+\s/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

// ---------------------------------------------------------------
// CONNEXION GOOGLE (pour synchroniser les discussions entre appareils)
// ---------------------------------------------------------------
const Auth = {
  get() {
    return JSON.parse(localStorage.getItem("zephyx_auth") || "null");
  },
  set(a) {
    localStorage.setItem("zephyx_auth", JSON.stringify(a));
  },
  clear() {
    localStorage.removeItem("zephyx_auth");
  },
};

function decodeJwt(token) {
  try {
    const payloadPart = token.split(".")[1];
    const json = decodeURIComponent(
      atob(payloadPart.replace(/-/g, "+").replace(/_/g, "/"))
        .split("")
        .map((c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"))
        .join("")
    );
    return JSON.parse(json);
  } catch {
    return null;
  }
}

let googleAuthRetries = 0;
function initGoogleAuth() {
  if (GOOGLE_CLIENT_ID.includes("REMPLACE_PAR_TON_CLIENT_ID")) {
    renderAuthArea();
    return;
  }
  if (!window.google || !window.google.accounts) {
    if (googleAuthRetries++ < 20) setTimeout(initGoogleAuth, 300);
    else renderAuthArea();
    return;
  }
  google.accounts.id.initialize({
    client_id: GOOGLE_CLIENT_ID,
    callback: handleCredentialResponse,
    auto_select: false,
  });
  renderAuthArea();
}

async function handleCredentialResponse(response) {
  const payload = decodeJwt(response.credential);
  if (!payload) return;
  Auth.set({
    idToken: response.credential,
    email: payload.email,
    name: payload.name,
    picture: payload.picture,
    exp: payload.exp,
  });
  renderAuthArea();
  await syncPull();
}

function signOut() {
  Auth.clear();
  if (window.google && window.google.accounts) google.accounts.id.disableAutoSelect();
  renderAuthArea();
}

function renderAuthArea() {
  const wrap = $("#authArea");
  if (!wrap) return;
  const auth = Auth.get();
  const isExpired = auth && auth.exp && Date.now() / 1000 > auth.exp;

  if (auth && !isExpired) {
    const badge = unlimitedStatus ? '<span class="unlimited-badge" title="Illimité">⚡</span>' : "";
    wrap.innerHTML = `
      <div class="auth-user">
        <img src="${auth.picture}" class="auth-avatar" referrerpolicy="no-referrer" alt="" />
        <span class="auth-name">${escapeHtml(auth.name || auth.email)}</span>
        ${badge}
        <button class="auth-signout" id="signOutBtn" title="Déconnexion">⏻</button>
      </div>`;
    $("#signOutBtn").addEventListener("click", signOut);
    return;
  }

  if (isExpired) Auth.clear();
  wrap.innerHTML = "";

  if (GOOGLE_CLIENT_ID.includes("REMPLACE_PAR_TON_CLIENT_ID")) {
    wrap.innerHTML = '<p class="hint" style="padding:0 4px;">Connexion Google non configurée.</p>';
    return;
  }
  const holder = document.createElement("div");
  wrap.appendChild(holder);
  if (window.google && window.google.accounts) {
    google.accounts.id.renderButton(holder, { theme: "filled_black", size: "medium", shape: "pill", width: 220 });
  }
}

// ---------------------------------------------------------------
// SYNCHRONISATION DES DISCUSSIONS ENTRE APPAREILS
// ---------------------------------------------------------------
let syncPushTimer = null;

function syncPush() {
  const auth = Auth.get();
  if (!auth) return;
  clearTimeout(syncPushTimer);
  syncPushTimer = setTimeout(async () => {
    try {
      await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.idToken}` },
        body: JSON.stringify({ chats }),
      });
    } catch (e) { /* on réessaiera au prochain changement */ }
  }, 1200);
}

async function syncPull() {
  const auth = Auth.get();
  if (!auth) return;
  try {
    const res = await fetch("/api/sync", { headers: { Authorization: `Bearer ${auth.idToken}` } });
    if (!res.ok) return;
    const data = await res.json();
    unlimitedStatus = data.unlimited || null;
    renderAuthArea();
    if (Array.isArray(data.chats) && data.chats.length > 0) {
      chats = data.chats;
      Store.setChats(chats);
      currentChatId = chats[0].id;
      renderChatList();
      renderMessages();
    } else {
      syncPush(); // rien côté serveur : on envoie l'état local comme première sauvegarde
    }
  } catch (e) { /* hors-ligne : on continue en local */ }
}

// ---------------------------------------------------------------
// PASSER EN ILLIMITE (CashPlus + validation manuelle)
// ---------------------------------------------------------------
const WHATSAPP_NUMBER = "212684640790";

function buildWhatsappLink() {
  const auth = Auth.get();
  const emailPart = auth && auth.email ? `Mon email Google : ${auth.email}. ` : "Mon email Google : (je me connecte d'abord avec Google dans l'app). ";
  const text = `Bonjour, je viens de payer sur Zephyx via CashPlus. ${emailPart}Voici ma preuve de paiement :`;
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}

function openUpgradeModal() {
  $("#whatsappBtn").href = buildWhatsappLink();
  const auth = Auth.get();
  if (auth && auth.email) {
    $("#paymentRef").textContent = "ZEPHYX-" + auth.email;
    $("#referralLink").textContent = buildReferralLink(auth.email);
  } else {
    $("#paymentRef").textContent = "Connecte-toi d'abord avec Google";
    $("#referralLink").textContent = "Connecte-toi pour obtenir ton lien";
  }
  if (unlimitedStatus) {
    $("#upgradeAlreadyActive").style.display = "block";
    $("#upgradeOffer").style.display = "none";
    $("#upgradeExpiryDate").textContent = new Date(unlimitedStatus.expiresAt).toLocaleDateString("fr-FR");
  } else {
    $("#upgradeAlreadyActive").style.display = "none";
    $("#upgradeOffer").style.display = "block";
  }
  $("#upgradeModal").classList.add("open");
}
function closeUpgradeModal() {
  $("#upgradeModal").classList.remove("open");
}

function buildReferralLink(email) {
  return `${location.origin}${location.pathname}?ref=${encodeURIComponent(btoa(email))}`;
}

async function handleReferralIfAny() {
  const auth = Auth.get();
  if (!auth) return;
  const params = new URLSearchParams(location.search);
  const ref = params.get("ref");
  if (!ref) return;
  let referrerEmail = "";
  try {
    referrerEmail = atob(decodeURIComponent(ref));
  } catch {
    return;
  }
  if (!referrerEmail || !referrerEmail.includes("@")) return;

  try {
    const res = await fetch("/api/referral", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.idToken}` },
      body: JSON.stringify({ referrerEmail }),
    });
    const data = await res.json();
    if (res.ok) {
      alert(`🎁 Parrainage activé ! Tu as maintenant ${data.yourBonus} messages bonus par jour.`);
      refreshQuota();
    }
  } catch (e) { /* pas grave, on ignore */ }

  // nettoie l'URL pour ne pas re-déclencher au prochain rechargement
  const cleanUrl = location.origin + location.pathname;
  history.replaceState({}, "", cleanUrl);
}

// ---------------------------------------------------------------
// COMPTEUR DE MESSAGES RESTANTS
// ---------------------------------------------------------------
async function refreshQuota() {
  try {
    const auth = Auth.get();
    const headers = {};
    if (auth && auth.idToken) headers["Authorization"] = `Bearer ${auth.idToken}`;
    const res = await fetch("/api/quota", { headers });
    if (!res.ok) return;
    const data = await res.json();
    const pill = $("#quotaPill");
    if (data.unlimited) {
      pill.textContent = "⚡ Illimité";
      pill.classList.remove("low");
    } else {
      pill.textContent = `${data.remaining}/${data.limit} messages restants`;
      pill.classList.toggle("low", data.remaining <= 3);
    }
  } catch (e) { /* pas grave */ }
}

// ---------------------------------------------------------------
// EXPORT DE TOUTE LA DISCUSSION
// ---------------------------------------------------------------
function exportCurrentChat() {
  const chat = getCurrentChat();
  if (!chat || chat.messages.length === 0) {
    alert("Cette discussion est vide.");
    return;
  }
  const lines = chat.messages.map((m) => {
    const who = m.role === "user" ? "Toi" : "Zephyx";
    if (m.image && !m.docName) return `${who} : [image]`;
    return `${who} : ${m.content || ""}`;
  });
  const fullText = `Discussion : ${chat.title}\n\n` + lines.join("\n\n");
  downloadPdf(`${chat.title.slice(0, 30).replace(/[^a-z0-9]/gi, "_") || "discussion"}.pdf`, fullText);
}

// ---------------------------------------------------------------
// THEME CLAIR / SOMBRE
// ---------------------------------------------------------------
function applyTheme() {
  const settings = Store.getSettings();
  const isLight = settings.theme === "light";
  document.body.classList.toggle("light", isLight);
  $("#themeToggleBtn").textContent = isLight ? "☀️" : "🌙";
}
function toggleTheme() {
  const settings = Store.getSettings();
  const next = settings.theme === "light" ? "dark" : "light";
  Store.setSettings({ ...settings, theme: next });
  applyTheme();
}

// ---------------------------------------------------------------
// REGLAGES / MODELE
// ---------------------------------------------------------------
function updateModelLabel() {
  const settings = Store.getSettings();
  $("#modelLabel").textContent = MODELS[settings.model] || "GPT-OSS 120B";
}

function openSettings() {
  const settings = Store.getSettings();
  $("#groqModel").value = settings.model || "openai/gpt-oss-120b";
  $("#personaSelect").value = settings.persona || "standard";
  $("#autoSpeakToggle").checked = !!settings.autoSpeak;
  $("#settingsModal").classList.add("open");
}
function closeSettings() {
  $("#settingsModal").classList.remove("open");
}
function saveSettings() {
  Store.setSettings({
    model: $("#groqModel").value,
    persona: $("#personaSelect").value,
    autoSpeak: $("#autoSpeakToggle").checked,
  });
  updateModelLabel();
  closeSettings();
}

function openSidebarMobile() {
  $("#sidebar").classList.add("open");
  $("#overlay").classList.add("open");
}
function closeSidebarMobile() {
  $("#sidebar").classList.remove("open");
  $("#overlay").classList.remove("open");
}

function openModelDropdown() {
  const settings = Store.getSettings();
  const currentModel = settings.model || "openai/gpt-oss-120b";

  const backdrop = document.createElement("div");
  backdrop.className = "dropdown-backdrop open";
  const dropdown = document.createElement("div");
  dropdown.className = "model-dropdown";

  Object.entries(MODELS).forEach(([value, label]) => {
    const opt = document.createElement("div");
    opt.className = "model-option" + (value === currentModel ? " active" : "");
    opt.textContent = label;
    opt.addEventListener("click", () => {
      Store.setSettings({ model: value });
      updateModelLabel();
      cleanup();
    });
    dropdown.appendChild(opt);
  });

  function cleanup() {
    backdrop.remove();
    dropdown.remove();
  }
  backdrop.addEventListener("click", cleanup);
  document.body.appendChild(backdrop);
  document.body.appendChild(dropdown);
}

function setSendButtonMode(mode) {
  const btn = $("#sendBtn");
  btn.disabled = false;
  if (mode === "stop") {
    btn.classList.add("stop-mode");
    btn.setAttribute("aria-label", "Arrêter");
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/></svg>';
  } else {
    btn.classList.remove("stop-mode");
    btn.setAttribute("aria-label", "Envoyer");
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"><path d="M4 12L20 4L13 20L11 13L4 12Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>';
  }
}

function autoResizeInput() {
  const input = $("#input");
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
}

// ---------------------------------------------------------------
// EVENEMENTS
// ---------------------------------------------------------------
function bindEvents() {
  $("#sendBtn").addEventListener("click", () => {
    if (isStreaming && currentAbortController) {
      currentAbortController.abort();
      return;
    }
    sendMessage();
  });
  $("#input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });
  $("#input").addEventListener("input", autoResizeInput);

  $("#newChatBtn").addEventListener("click", () => {
    createNewChat();
    renderChatList();
    renderMessages();
    closeSidebarMobile();
  });

  $("#settingsBtn").addEventListener("click", openSettings);
  $("#closeSettingsBtn").addEventListener("click", closeSettings);
  $("#upgradeBtn").addEventListener("click", openUpgradeModal);
  $("#closeUpgradeBtn").addEventListener("click", closeUpgradeModal);
  $("#upgradeModal").addEventListener("click", (e) => {
    if (e.target.id === "upgradeModal") closeUpgradeModal();
  });
  $("#saveSettingsBtn").addEventListener("click", saveSettings);
  $("#settingsModal").addEventListener("click", (e) => {
    if (e.target.id === "settingsModal") closeSettings();
  });
  $("#clearDataBtn").addEventListener("click", () => {
    if (confirm("Effacer toutes tes discussions ? C'est irréversible.")) {
      chats = [];
      createNewChat();
      Store.setChats(chats);
      renderChatList();
      renderMessages();
      closeSettings();
    }
  });

  $("#openSidebarBtn").addEventListener("click", openSidebarMobile);
  $("#closeSidebarBtn").addEventListener("click", closeSidebarMobile);
  $("#overlay").addEventListener("click", closeSidebarMobile);

  $("#modelPicker").addEventListener("click", openModelDropdown);

  $("#attachBtn").addEventListener("click", () => $("#fileInput").click());
  $("#fileInput").addEventListener("change", handleFileSelect);
  $("#imageModeBtn").addEventListener("click", toggleImageGenMode);
  $("#micBtn").addEventListener("click", toggleVoiceInput);

  $("#chatSearch").addEventListener("input", renderChatList);

  $("#exportChatBtn").addEventListener("click", exportCurrentChat);
  $("#themeToggleBtn").addEventListener("click", toggleTheme);

  $("#dismissWarning").addEventListener("click", () => {
    $("#quotaWarningBanner").style.display = "none";
  });

  $("#copyRefBtn").addEventListener("click", () => {
    const text = $("#paymentRef").textContent;
    navigator.clipboard.writeText(text).catch(() => {});
  });
  $("#copyReferralBtn").addEventListener("click", () => {
    const text = $("#referralLink").textContent;
    navigator.clipboard.writeText(text).catch(() => {});
  });

  document.querySelectorAll(".suggestion").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#input").value = btn.dataset.prompt;
      autoResizeInput();
      sendMessage();
    });
  });
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  });
}

init();
