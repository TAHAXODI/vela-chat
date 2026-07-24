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
  setChats(chats) {
    localStorage.setItem("zephyx_chats", JSON.stringify(chats));
  },
};

let chats = Store.getChats();
let currentChatId = null;
let isStreaming = false;
let imageGenMode = false;
let pendingAttachment = null; // { type: "image", dataUrl, name } | { type: "doc", text, name }

const MODELS = {
  "openai/gpt-oss-120b": "GPT-OSS 120B",
  "openai/gpt-oss-20b": "GPT-OSS 20B",
  "qwen/qwen3.6-27b": "Qwen 3.6 27B (vision)",
};
const DEFAULT_TEXT_DISCLAIMER = "Zephyx peut se tromper. Vérifie les infos importantes. Limité à 30 messages/jour par visiteur.";
const IMAGE_MODE_DISCLAIMER = "Mode génération d'image (gratuit, via Pollinations.ai). Décris ce que tu veux voir.";

function init() {
  if (chats.length === 0) createNewChat();
  else currentChatId = chats[0].id;
  renderChatList();
  renderMessages();
  updateModelLabel();
  bindEvents();
  autoResizeInput();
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
  list.innerHTML = "";
  chats.forEach((chat) => {
    const item = document.createElement("div");
    item.className = "chat-item" + (chat.id === currentChatId ? " active" : "");
    item.innerHTML = `<span class="title">${escapeHtml(chat.title)}</span><span class="del">✕</span>`;
    item.querySelector(".title").addEventListener("click", () => {
      currentChatId = chat.id;
      renderChatList();
      renderMessages();
      closeSidebarMobile();
    });
    item.querySelector(".del").addEventListener("click", (e) => {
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
  chat.messages.forEach((m) => wrap.appendChild(buildMessageRow(m.role, m.content, m)));
  scrollToBottom();
}

function buildMessageRow(role, content, extra) {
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
  } else if (extra.image) {
    const img = document.createElement("img");
    img.src = extra.image;
    img.className = "chat-image";
    bubble.appendChild(img);
    bubble.appendChild(buildDownloadImageActions(extra.image, extra.imagePrompt || "image"));
  } else {
    bubble.innerHTML = renderMarkdown(content);
    if (content) bubble.appendChild(buildExportActions(content));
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

  const wrap = $("#messages");
  const typingRow = buildMessageRow("assistant", "");
  typingRow.querySelector(".bubble").innerHTML =
    '<div class="typing-dots"><span></span><span></span><span></span></div>';
  wrap.appendChild(typingRow);
  scrollToBottom();

  isStreaming = true;
  $("#sendBtn").disabled = true;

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

    await streamChat(chat.messages, onChunk);

    if (!fullText) fullText = "(réponse vide)";
    bubble.innerHTML = renderMarkdown(fullText);
    bubble.appendChild(buildExportActions(fullText));
    chat.messages.push({ role: "assistant", content: fullText });
    Store.setChats(chats);
  } catch (err) {
    typingRow.querySelector(".bubble").outerHTML =
      `<div class="error-bubble">${escapeHtml(err.message || String(err))}</div>`;
  } finally {
    isStreaming = false;
    $("#sendBtn").disabled = false;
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

async function streamChat(messages, onChunk) {
  const settings = Store.getSettings();
  const model = settings.model || "openai/gpt-oss-120b";
  const recent = messages.slice(-20); // limite la taille de la requête sur les longues discussions

  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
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
    bubble.appendChild(buildDownloadImageActions(url, prompt));
    chat.messages.push({ role: "assistant", content: "", image: url, imagePrompt: prompt });
    Store.setChats(chats);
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

function buildDownloadImageActions(url, prompt) {
  const row = document.createElement("div");
  row.className = "msg-actions";
  const btn = document.createElement("button");
  btn.className = "msg-action-btn";
  btn.textContent = "⬇ Télécharger l'image";
  btn.addEventListener("click", () => {
    const filename = (prompt || "image").slice(0, 30).replace(/[^a-z0-9]/gi, "_") + ".jpg";
    downloadRemoteFile(url, filename);
  });
  row.appendChild(btn);
  return row;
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
// EXPORT DES REPONSES (.txt / .pdf)
// ---------------------------------------------------------------
function buildExportActions(text) {
  const row = document.createElement("div");
  row.className = "msg-actions";

  const txtBtn = document.createElement("button");
  txtBtn.className = "msg-action-btn";
  txtBtn.textContent = "📄 .txt";
  txtBtn.addEventListener("click", () => downloadText("reponse.txt", text));

  const pdfBtn = document.createElement("button");
  pdfBtn.className = "msg-action-btn";
  pdfBtn.textContent = "📄 .pdf";
  pdfBtn.addEventListener("click", () => downloadPdf("reponse.pdf", text));

  row.appendChild(txtBtn);
  row.appendChild(pdfBtn);
  return row;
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
// REGLAGES / MODELE
// ---------------------------------------------------------------
function updateModelLabel() {
  const settings = Store.getSettings();
  $("#modelLabel").textContent = MODELS[settings.model] || "GPT-OSS 120B";
}

function openSettings() {
  const settings = Store.getSettings();
  $("#groqModel").value = settings.model || "openai/gpt-oss-120b";
  $("#settingsModal").classList.add("open");
}
function closeSettings() {
  $("#settingsModal").classList.remove("open");
}
function saveSettings() {
  Store.setSettings({ model: $("#groqModel").value });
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

function autoResizeInput() {
  const input = $("#input");
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
}

// ---------------------------------------------------------------
// EVENEMENTS
// ---------------------------------------------------------------
function bindEvents() {
  $("#sendBtn").addEventListener("click", sendMessage);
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
