// app.js — Vela
// Plus besoin de clé API côté visiteur : tout passe par /api/chat,
// une fonction serveur qui garde la vraie clé Groq bien cachée.

const $ = (sel) => document.querySelector(sel);

const Store = {
  getSettings() {
    return JSON.parse(localStorage.getItem("vela_settings") || "{}");
  },
  setSettings(s) {
    localStorage.setItem("vela_settings", JSON.stringify(s));
  },
  getChats() {
    return JSON.parse(localStorage.getItem("vela_chats") || "[]");
  },
  setChats(chats) {
    localStorage.setItem("vela_chats", JSON.stringify(chats));
  },
};

let chats = Store.getChats();
let currentChatId = null;
let isStreaming = false;

const MODELS = {
  "llama-3.3-70b-versatile": "Llama 3.3 70B",
  "llama-3.1-8b-instant": "Llama 3.1 8B",
  "gemma2-9b-it": "Gemma 2 9B",
};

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
  chat.messages.forEach((m) => wrap.appendChild(buildMessageRow(m.role, m.content)));
  scrollToBottom();
}

function buildMessageRow(role, content) {
  const row = document.createElement("div");
  row.className = "msg-row " + (role === "user" ? "user" : "ai");

  const avatar = document.createElement("div");
  avatar.className = "avatar " + (role === "user" ? "user" : "ai");
  avatar.textContent = role === "user" ? "Toi" : "V";

  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.innerHTML = role === "user" ? escapeHtml(content) : renderMarkdown(content);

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

async function sendMessage() {
  const input = $("#input");
  const text = input.value.trim();
  if (!text || isStreaming) return;

  const chat = getCurrentChat();
  chat.messages.push({ role: "user", content: text });
  if (chat.title === "Nouvelle discussion") chat.title = text.slice(0, 40);
  Store.setChats(chats);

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
// Appel au serveur (la vraie clé Groq est cachée côté Netlify)
// ---------------------------------------------------------------
async function streamChat(messages, onChunk) {
  const settings = Store.getSettings();
  const model = settings.model || "llama-3.3-70b-versatile";

  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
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

function updateModelLabel() {
  const settings = Store.getSettings();
  $("#modelLabel").textContent = MODELS[settings.model] || "Llama 3.3 70B";
}

function openSettings() {
  const settings = Store.getSettings();
  $("#groqModel").value = settings.model || "llama-3.3-70b-versatile";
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
  const currentModel = settings.model || "llama-3.3-70b-versatile";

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
