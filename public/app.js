/* ==========================================================================
   OpenCode Voice — logique client (aucune dépendance)
   Boucle vocale : micro → texte (Web Speech) → OpenCode → réponse → synthèse
   ========================================================================== */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const HAS_TTS = 'speechSynthesis' in window;

  // ─────────────────────────── Utilitaires ───────────────────────────

  const LS = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem('ocv.' + key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem('ocv.' + key, JSON.stringify(value));
      } catch {
        /* stockage indisponible : on ignore */
      }
    },
  };

  let toastTimer = null;
  function toast(message, kind = 'info') {
    const el = $('#toast');
    el.textContent = message;
    el.classList.toggle('error', kind === 'error');
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* réponse sans JSON */
    }
    if (!res.ok) throw new Error((data && data.error) || `Erreur HTTP ${res.status}`);
    return data;
  }

  function formatTime(ms) {
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /** Rendu Markdown léger et sûr (le texte est échappé avant toute mise en forme). */
  function renderMarkdown(src) {
    const codeBlocks = [];
    let text = String(src || '').replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
      codeBlocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
      return `\u0000CODE${codeBlocks.length - 1}\u0000`;
    });
    text = escapeHtml(text);
    text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

    const out = [];
    let list = null;
    const flushList = () => {
      if (list) {
        out.push(`<ul>${list.join('')}</ul>`);
        list = null;
      }
    };
    for (const line of text.split('\n')) {
      const ph = /^\u0000CODE(\d+)\u0000$/.exec(line.trim());
      if (ph) {
        flushList();
        out.push(codeBlocks[Number(ph[1])]);
        continue;
      }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) {
        flushList();
        out.push(`<div class="md-h">${heading[2]}</div>`);
        continue;
      }
      const item = /^\s*(?:[-*•]|\d+\.)\s+(.*)$/.exec(line);
      if (item) {
        if (!list) list = [];
        list.push(`<li>${item[1]}</li>`);
        continue;
      }
      flushList();
      if (line.trim() === '') {
        out.push('<div class="md-gap"></div>');
        continue;
      }
      out.push(`<p>${line}</p>`);
    }
    flushList();
    return out.join('');
  }

  const TOOL_LABELS = {
    shell: 'Terminal',
    bash: 'Terminal',
    read: 'Lecture',
    write: 'Écriture',
    edit: 'Édition',
    apply_patch: 'Patch',
    glob: 'Fichiers',
    grep: 'Recherche',
    list: 'Dossier',
    ls: 'Dossier',
    webfetch: 'Web',
    websearch: 'Recherche web',
    todowrite: 'Tâches',
    task: 'Sous-agent',
    question: 'Question',
    skill: 'Compétence',
    browser: 'Navigateur',
    lsp: 'Analyse',
  };
  const toolLabel = (name) => TOOL_LABELS[String(name || '').toLowerCase()] || name || 'Outil';

  // ─────────────────────────── État ───────────────────────────

  const state = {
    connected: false,
    health: null,
    sessionID: null,
    sessions: [],
    models: [],
    model: null,
    messages: [],
    busy: false,
    voiceState: 'idle', // idle | listening | thinking | speaking
    callMode: false,
    awaiting: false,
    awaitingSince: 0,
    tempUser: null,
    permissions: [],
    forms: [],
    lang: LS.get('lang', 'fr-FR'),
    voiceURI: LS.get('voiceURI', ''),
    rate: LS.get('rate', 1.05),
    autoSpeak: LS.get('autoSpeak', true),
    announce: LS.get('announce', true),
    bargeIn: LS.get('bargeIn', true),
    muted: false, // voix coupée pour le tour en cours
  };

  let recognition = null;
  let heard = '';
  let silenceTimer = null;
  let recentSpeech = []; // dernières phrases lues, pour reconnaître l'écho
  let lastSpeechEnd = 0;
  let pollTimer = null;
  let speakRun = 0;
  let currentUtterance = null;
  let speechQueue = [];
  let speechActive = false;
  let speechDone = null;
  const spokenChars = new Map(); // id du message → caractères déjà lus
  const announcedTools = new Set();
  let audioCtx = null;
  let meter = null;
  let voices = [];
  let lastTranscriptSig = '';
  let lastPendingSig = '';
  let lastActivitySig = '';
  let lastModelsSig = '';
  const announcedRequests = new Set();

  // ─────────────────────────── Éléments DOM ───────────────────────────

  const el = {};

  function cacheElements() {
    const ids = [
      'connCard', 'connDot', 'connTitle', 'connUrl', 'connDir',
      'sessionSelect', 'newSessionBtn', 'modelSelect', 'variantField', 'variantSelect',
      'langSelect', 'voiceSelect', 'rateRange', 'rateValue', 'autoSpeakToggle', 'announceToggle', 'bargeToggle', 'keyForm', 'providerSelect', 'keyInput',
      'sessionTitle', 'statusPill', 'statusText', 'callBtn', 'callBtnText',
      'banner', 'bannerText', 'bannerClose', 'transcript', 'emptyState', 'messages',
      'pendingZone', 'interim', 'interimText', 'textForm', 'textInput',
      'micBtn', 'activityCount', 'activityList', 'toast',
    ];
    for (const id of ids) el[id] = document.getElementById(id);
  }

  // ─────────────────────────── Connexion / santé ───────────────────────────

  async function refreshHealth() {
    try {
      const h = await api('/api/health');
      state.health = h;
      state.connected = Boolean(h.ok);
    } catch (err) {
      state.connected = false;
      state.health = { ok: false, error: err.message, directory: '' };
    }
    renderConnection();
    return state.health;
  }

  function renderConnection() {
    const h = state.health || {};
    el.connDot.classList.toggle('ok', Boolean(h.ok));
    el.connDot.classList.toggle('ko', !h.ok);
    if (h.ok) {
      el.connTitle.textContent = `OpenCode${h.version ? ' v' + h.version : ''} · connecté`;
      el.connUrl.textContent = h.url || '';
    } else {
      el.connTitle.textContent = 'OpenCode injoignable';
      el.connUrl.textContent = h.error || '';
    }
    el.connDir.textContent = h.directory || '';
    el.connDir.title = h.directory || '';
  }

  function showBanner(text, kind = 'warn') {
    el.bannerText.textContent = text;
    el.banner.classList.toggle('error', kind === 'error');
    el.banner.classList.remove('hidden');
  }

  // ─────────────────────────── Modèles ───────────────────────────

  async function loadModels() {
    try {
      const res = await api('/api/models');
      state.models = res.models || [];
      renderModelSelect();
    } catch (err) {
      toast('Chargement des modèles impossible : ' + err.message, 'error');
    }
  }

  function modelKey(m) {
    return m ? `${m.providerID}/${m.id}` : '';
  }

  function renderModelSelect() {
    const groups = new Map();
    for (const m of state.models) {
      const g = m.providerName || m.providerID;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(m);
    }
    el.modelSelect.innerHTML = '';
    for (const [groupName, list] of groups) {
      const og = document.createElement('optgroup');
      og.label = groupName;
      for (const m of list) {
        og.appendChild(new Option(m.free ? `${m.name} · gratuit` : m.name, modelKey(m)));
      }
      el.modelSelect.appendChild(og);
    }
    lastModelsSig = '';
    syncModelUI();
  }

  function syncModelUI() {
    if (!state.model) return;
    const key = modelKey(state.model);
    if (![...el.modelSelect.options].some((o) => o.value === key)) {
      const m = state.models.find((x) => modelKey(x) === key);
      const og = document.createElement('optgroup');
      og.label = m?.providerName || state.model.providerID || 'Modèle';
      og.appendChild(new Option(m?.name || state.model.id, key));
      el.modelSelect.appendChild(og);
    }
    el.modelSelect.value = key;
    populateVariants();
  }

  function populateVariants() {
    const m = state.models.find((x) => modelKey(x) === modelKey(state.model));
    const variants = m?.variants || [];
    el.variantSelect.innerHTML = '';
    if (variants.length <= 1) {
      el.variantField.classList.add('hidden');
      el.variantSelect.value = '';
      return;
    }
    el.variantField.classList.remove('hidden');
    el.variantSelect.appendChild(new Option('Par défaut', ''));
    for (const v of variants) el.variantSelect.appendChild(new Option(v, v));
    const current = state.model.variant || '';
    el.variantSelect.value = variants.includes(current) ? current : '';
  }

  async function applyModelToSession() {
    if (!state.sessionID || !state.model) return;
    try {
      await api(`/api/sessions/${encodeURIComponent(state.sessionID)}/model`, {
        method: 'POST',
        body: JSON.stringify({ model: state.model }),
      });
      toast(`Modèle : ${state.model.id}${state.model.variant ? ' · ' + state.model.variant : ''}`);
    } catch (err) {
      toast('Changement de modèle impossible : ' + err.message, 'error');
    }
  }

  /** Variante la plus rapide proposée par le modèle. */
  const fastVariant = (m) => ['none', 'minimal', 'low'].find((v) => m?.variants?.includes(v));

  function onModelChange() {
    const key = el.modelSelect.value;
    const m = state.models.find((x) => modelKey(x) === key);
    if (!m) return;
    state.model = { providerID: m.providerID, id: m.id };
    LS.set('model', key);
    const savedVariant = LS.get('variant:' + key, '');
    const variant = savedVariant && m.variants.includes(savedVariant) ? savedVariant : fastVariant(m);
    if (variant) state.model.variant = variant;
    populateVariants();
    applyModelToSession();
  }

  function onVariantChange() {
    if (!state.model) return;
    const v = el.variantSelect.value;
    if (v) state.model.variant = v;
    else delete state.model.variant;
    LS.set('variant:' + modelKey(state.model), v);
    applyModelToSession();
  }

  // ─────────────────────────── Clés API ───────────────────────────

  async function loadIntegrations() {
    try {
      const { integrations } = await api('/api/integrations');
      const selected = el.providerSelect.value;
      el.providerSelect.innerHTML = '';
      for (const i of integrations) {
        el.providerSelect.appendChild(new Option(i.connected ? `✓ ${i.name}` : i.name, i.id));
      }
      el.providerSelect.value = selected || 'openai';
    } catch (err) {
      toast('Liste des fournisseurs indisponible : ' + err.message, 'error');
    }
  }

  async function onKeySubmit(e) {
    e.preventDefault();
    const id = el.providerSelect.value;
    const key = el.keyInput.value.trim();
    if (!id || !key) return;
    el.keyInput.value = '';
    try {
      await api(`/api/integrations/${encodeURIComponent(id)}/key`, { method: 'POST', body: JSON.stringify({ key }) });
      toast('Clé enregistrée dans OpenCode. Choisis un modèle dans la liste.');
      // OpenCode met un instant à publier les modèles du nouveau fournisseur.
      setTimeout(() => {
        loadModels();
        loadIntegrations();
      }, 1200);
    } catch (err) {
      toast('Clé refusée : ' + err.message, 'error');
    }
  }

  // ─────────────────────────── Sessions ───────────────────────────

  async function loadSessions() {
    try {
      const res = await api('/api/sessions');
      state.sessions = res.sessions || [];
      renderSessionSelect();
    } catch (err) {
      toast('Chargement des sessions impossible : ' + err.message, 'error');
    }
  }

  function renderSessionSelect() {
    el.sessionSelect.innerHTML = '';
    for (const s of state.sessions) {
      el.sessionSelect.appendChild(new Option(s.title || 'Sans titre', s.id));
    }
    if (state.sessionID) el.sessionSelect.value = state.sessionID;
  }

  async function chooseInitialSession() {
    const stored = LS.get('sessionID', null);
    const existing = stored ? state.sessions.find((s) => s.id === stored) : null;
    if (existing) {
      await openSession(existing.id);
    } else {
      await createSession();
    }
  }

  async function createSession() {
    const preferredKey = LS.get('model', '');
    const preferred = state.models.find((m) => modelKey(m) === preferredKey);
    const fallback = state.health?.defaultModel || state.models[0];
    const chosen = preferred || (fallback ? state.models.find((m) => modelKey(m) === modelKey(fallback)) || fallback : null);
    const body = { title: 'Appel vocal' };
    if (chosen) {
      const variant = LS.get('variant:' + modelKey(chosen), '') || fastVariant(chosen);
      body.model = { providerID: chosen.providerID, id: chosen.id, ...(variant ? { variant } : {}) };
    }
    try {
      const res = await api('/api/sessions', { method: 'POST', body: JSON.stringify(body) });
      const session = res.session;
      state.sessions = [session, ...state.sessions.filter((s) => s.id !== session.id)];
      renderSessionSelect();
      await openSession(session.id);
    } catch (err) {
      toast('Création de session impossible : ' + err.message, 'error');
    }
  }

  async function openSession(id) {
    state.sessionID = id;
    LS.set('sessionID', id);
    state.awaiting = false;
    state.awaitingSince = 0;
    state.tempUser = null;
    state.messages = [];
    state.permissions = [];
    state.forms = [];
    state.busy = false;
    announcedRequests.clear();
    lastTranscriptSig = '';
    lastPendingSig = '';
    lastActivitySig = '';

    const session = state.sessions.find((s) => s.id === id);
    if (session?.model?.providerID && session?.model?.id) {
      state.model = { ...session.model };
    } else if (!state.model) {
      const fallback = state.health?.defaultModel || state.models[0];
      if (fallback) state.model = { providerID: fallback.providerID, id: fallback.id };
    }
    syncModelUI();
    renderSessionSelect();
    el.sessionTitle.textContent = session?.title || 'Appel vocal';
    renderPending();
    renderActivity();
    await loadMessages();
  }

  async function loadMessages() {
    if (!state.sessionID) return;
    const sid = state.sessionID;
    try {
      const res = await api(`/api/sessions/${encodeURIComponent(sid)}/messages`);
      if (sid !== state.sessionID) return;
      state.messages = res.messages || [];
      state.tempUser = null;
      lastTranscriptSig = '';
      renderMessages();
      renderActivity();
    } catch (err) {
      toast('Chargement des messages impossible : ' + err.message, 'error');
    }
  }

  // ─────────────────────────── Rendu : transcription ───────────────────────────

  function isNearBottom() {
    const t = el.transcript;
    return t.scrollHeight - t.scrollTop - t.clientHeight < 140;
  }

  function scrollToBottom(smooth = true) {
    el.transcript.scrollTo({ top: el.transcript.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }

  function lastAssistant() {
    for (let i = state.messages.length - 1; i >= 0; i--) {
      if (state.messages[i].role === 'assistant') return state.messages[i];
    }
    return null;
  }

  function buildMessageEl(m) {
    const wrap = document.createElement('div');
    wrap.className = `msg ${m.role}${m.temp ? ' temp' : ''}`;
    if (m.role === 'assistant' && m.streaming) wrap.classList.add('streaming');
    if (m.role === 'assistant' && m.error) wrap.classList.add('error');

    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    if (m.role === 'user') {
      bubble.textContent = m.text || '';
    } else {
      const hasText = Boolean(m.text && m.text.trim());
      bubble.innerHTML = renderMarkdown(m.text || '');
      if (m.error) {
        const err = document.createElement('p');
        err.textContent = `⚠ ${m.error}`;
        bubble.appendChild(err);
      }
      if (!hasText && !m.error && (m.streaming || state.awaiting)) {
        const typing = document.createElement('span');
        typing.className = 'typing';
        typing.innerHTML = '<i></i><i></i><i></i>';
        bubble.appendChild(typing);
      }
    }
    wrap.appendChild(bubble);

    if (m.role === 'assistant' && m.tools?.length) {
      const tools = document.createElement('div');
      tools.className = 'tools';
      for (const t of m.tools) {
        const chip = document.createElement('span');
        chip.className = 'tool-chip';
        chip.dataset.status = t.status || 'completed';
        const name = document.createElement('b');
        name.textContent = toolLabel(t.name);
        chip.appendChild(name);
        if (t.title || t.input) {
          const detail = document.createElement('span');
          detail.className = 'tdetail';
          detail.textContent = t.title || t.input;
          chip.appendChild(detail);
        }
        tools.appendChild(chip);
      }
      wrap.appendChild(tools);
    }

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const who = document.createElement('span');
    if (m.role === 'user') who.textContent = 'Toi';
    else {
      who.classList.add('agent-tag');
      who.textContent = m.agent ? `Agent · ${m.agent}` : 'Agent';
    }
    meta.appendChild(who);
    const when = formatTime(m.time);
    if (when) {
      const time = document.createElement('span');
      time.textContent = when;
      meta.appendChild(time);
    }
    wrap.appendChild(meta);
    return wrap;
  }

  function renderMessages(force = false) {
    const list = [...state.messages];
    if (state.tempUser) {
      const confirmed = list.some(
        (m) => m.role === 'user' && m.text === state.tempUser && (m.time || 0) >= state.awaitingSince - 3000
      );
      if (!confirmed) list.push({ id: 'tmp-user', role: 'user', text: state.tempUser, time: state.awaitingSince, temp: true });
    }

    const sig = [
      state.sessionID,
      state.awaiting ? 1 : 0,
      list
        .map(
          (m) =>
            `${m.id}:${m.role}:${(m.text || '').length}:${m.tools?.length || 0}:${(m.tools || [])
              .map((t) => (t.status || '')[0] || '?')
              .join('')}:${m.streaming ? 1 : 0}:${m.error || ''}`
        )
        .join(';'),
    ].join('|');
    if (!force && sig === lastTranscriptSig) return;
    lastTranscriptSig = sig;

    const stick = isNearBottom();
    el.messages.innerHTML = '';
    for (const m of list) el.messages.appendChild(buildMessageEl(m));
    el.emptyState.classList.toggle('hidden', list.length > 0);
    if (stick) scrollToBottom(false);
  }

  // ─────────────────────────── Rendu : activité ───────────────────────────

  function renderActivity() {
    const allTools = [];
    for (const m of state.messages) {
      if (m.role !== 'assistant' || !m.tools?.length) continue;
      for (const t of m.tools) allTools.push({ ...t, msgTime: m.time });
    }
    const sig = allTools.map((t) => `${t.id}:${t.name}:${t.status}:${t.title || t.input || ''}`).join('|');
    if (sig === lastActivitySig) return;
    lastActivitySig = sig;

    el.activityCount.textContent = String(allTools.length);
    el.activityList.innerHTML = '';
    if (allTools.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'activity-empty';
      empty.innerHTML = "Aucune action pour l'instant.<br>Lance un appel et demande quelque chose à ton agent.";
      el.activityList.appendChild(empty);
      return;
    }
    for (const t of allTools.slice(-14).reverse()) {
      const item = document.createElement('div');
      item.className = 'activity-item';
      item.dataset.status = t.status || 'completed';

      const top = document.createElement('div');
      top.className = 'activity-top';
      const dot = document.createElement('i');
      top.appendChild(dot);
      const label = document.createElement('span');
      label.textContent = toolLabel(t.name);
      top.appendChild(label);
      item.appendChild(top);

      const detailText = t.title || t.input;
      if (detailText) {
        const detail = document.createElement('div');
        detail.className = 'activity-detail';
        detail.textContent = detailText;
        detail.title = detailText;
        item.appendChild(detail);
      }
      el.activityList.appendChild(item);
    }
  }

  // ─────────────────────────── Rendu : permissions & formulaires ───────────────────────────

  const ACTION_LABELS = {
    bash: 'Exécuter une commande',
    shell: 'Exécuter une commande',
    read: 'Lire un fichier',
    write: 'Écrire un fichier',
    edit: 'Modifier un fichier',
    webfetch: 'Accéder à un site web',
    websearch: 'Rechercher sur le web',
    browser: 'Utiliser le navigateur',
    skill: 'Charger une compétence',
    task: 'Lancer un sous-agent',
    external_directory: 'Accéder à un dossier externe',
  };

  function renderPending() {
    const sig = JSON.stringify([state.permissions, state.forms]);
    if (sig === lastPendingSig) return;
    lastPendingSig = sig;

    el.pendingZone.innerHTML = '';
    for (const p of state.permissions) el.pendingZone.appendChild(buildPermissionCard(p));
    for (const f of state.forms) el.pendingZone.appendChild(buildFormCard(f));
    if (state.permissions.length || state.forms.length) scrollToBottom(true);
  }

  function buildPermissionCard(p) {
    const card = document.createElement('div');
    card.className = 'card';

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = `🔐 Autorisation demandée — ${ACTION_LABELS[p.action] || p.action}`;
    card.appendChild(title);

    if (p.resources?.length) {
      const detail = document.createElement('div');
      detail.className = 'card-detail';
      detail.textContent = p.resources.join('\n');
      card.appendChild(detail);
    }
    if (p.message) {
      const msg = document.createElement('div');
      msg.className = 'card-detail';
      msg.textContent = p.message;
      card.appendChild(msg);
    }

    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const buttons = [
      { decision: 'once', label: 'Autoriser une fois', cls: 'allow' },
      { decision: 'always', label: 'Toujours autoriser', cls: '' },
      { decision: 'reject', label: 'Refuser', cls: 'reject' },
    ];
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.className = `btn ${b.cls}`.trim();
      btn.textContent = b.label;
      btn.addEventListener('click', async () => {
        for (const sibling of actions.querySelectorAll('button')) sibling.disabled = true;
        try {
          await api(`/api/sessions/${encodeURIComponent(state.sessionID)}/permission/${encodeURIComponent(p.id)}/reply`, {
            method: 'POST',
            body: JSON.stringify({ decision: b.decision }),
          });
          state.permissions = state.permissions.filter((x) => x.id !== p.id);
          announcedRequests.delete('perm:' + p.id);
          lastPendingSig = '';
          renderPending();
        } catch (err) {
          toast('Réponse impossible : ' + err.message, 'error');
          for (const sibling of actions.querySelectorAll('button')) sibling.disabled = false;
        }
      });
      actions.appendChild(btn);
    }
    card.appendChild(actions);
    return card;
  }

  function buildFormCard(form) {
    const card = document.createElement('form');
    card.className = 'card form-card';

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = `💬 ${form.title || "Question de l'agent"}`;
    card.appendChild(title);

    const inputs = new Map();
    for (const field of form.fields || []) {
      if (!field || field.hidden) continue;
      if (field.type === 'external') {
        const link = document.createElement('a');
        link.href = field.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'card-detail';
        link.textContent = field.title || field.url;
        card.appendChild(link);
        continue;
      }

      const wrap = document.createElement('label');
      wrap.className = 'field form-field';
      const span = document.createElement('span');
      span.textContent = field.title || field.key;
      wrap.appendChild(span);

      let ctl;
      if (field.type === 'boolean') {
        ctl = document.createElement('input');
        ctl.type = 'checkbox';
        ctl.checked = Boolean(field.default);
      } else if (field.type === 'integer' || field.type === 'number') {
        ctl = document.createElement('input');
        ctl.type = 'number';
        if (field.type === 'integer') ctl.step = '1';
        else ctl.step = 'any';
        if (field.minimum != null) ctl.min = field.minimum;
        if (field.maximum != null) ctl.max = field.maximum;
        if (field.default != null) ctl.value = field.default;
      } else if (field.type === 'multiselect') {
        ctl = document.createElement('select');
        ctl.multiple = true;
        ctl.size = Math.min(Math.max((field.options || []).length, 2), 5);
        for (const o of field.options || []) {
          ctl.appendChild(new Option(o.label || o.value, o.value, false, (field.default || []).includes(o.value)));
        }
      } else if (Array.isArray(field.options) && field.options.length) {
        ctl = document.createElement('select');
        ctl.appendChild(new Option('— Choisir —', ''));
        for (const o of field.options) ctl.appendChild(new Option(o.label || o.value, o.value));
        if (field.default != null) ctl.value = field.default;
      } else {
        ctl = document.createElement('input');
        ctl.type = 'text';
        if (field.placeholder) ctl.placeholder = field.placeholder;
        if (field.default != null) ctl.value = field.default;
      }
      wrap.appendChild(ctl);
      card.appendChild(wrap);
      inputs.set(field.key, { field, ctl });
    }

    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'btn primary';
    submit.textContent = 'Répondre';
    actions.appendChild(submit);
    card.appendChild(actions);

    card.addEventListener('submit', async (e) => {
      e.preventDefault();
      const answer = {};
      for (const [key, { field, ctl }] of inputs) {
        if (field.type === 'boolean') answer[key] = ctl.checked;
        else if (field.type === 'multiselect') answer[key] = [...ctl.selectedOptions].map((o) => o.value);
        else if (field.type === 'integer') {
          if (ctl.value !== '') answer[key] = parseInt(ctl.value, 10);
        } else if (field.type === 'number') {
          if (ctl.value !== '') answer[key] = Number(ctl.value);
        } else if (ctl.value !== '') answer[key] = ctl.value;
      }
      submit.disabled = true;
      try {
        await api(`/api/sessions/${encodeURIComponent(state.sessionID)}/form/${encodeURIComponent(form.id)}/reply`, {
          method: 'POST',
          body: JSON.stringify({ answer }),
        });
        state.forms = state.forms.filter((f) => f.id !== form.id);
        announcedRequests.delete('form:' + form.id);
        lastPendingSig = '';
        renderPending();
        toast("Réponse envoyée à l'agent");
      } catch (err) {
        toast('Réponse impossible : ' + err.message, 'error');
        submit.disabled = false;
      }
    });
    return card;
  }

  // ─────────────────────────── Synchronisation live ───────────────────────────

  function pollSoon(delay = 120) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(pollTick, delay);
  }

  async function pollTick() {
    let delay = 2400;
    const sid = state.sessionID;
    if (sid) {
      try {
        const live = await api(`/api/sessions/${encodeURIComponent(sid)}/live`);
        if (sid === state.sessionID) {
          handleLive(live);
          const active =
            state.busy || state.voiceState === 'thinking' || state.permissions.length > 0 || state.forms.length > 0;
          delay = active ? 250 : 2400;
        }
      } catch {
        delay = 3000;
      }
    }
    pollTimer = setTimeout(pollTick, delay);
  }

  function handleLive(live) {
    const wasBusy = state.busy;
    state.busy = Boolean(live.busy);

    state.messages = live.messages || [];
    state.tempUser = null;
    renderMessages();
    renderActivity();

    state.permissions = live.permissions || [];
    state.forms = live.forms || [];
    renderPending();

    if (state.awaiting) {
      announceTools();
      speakProgress();
    }

    // Annonce vocale/visuelle des nouvelles demandes
    let ask = false;
    for (const p of state.permissions) {
      const key = 'perm:' + p.id;
      if (!announcedRequests.has(key)) {
        announcedRequests.add(key);
        ask = true;
        toast(`L'agent demande une autorisation : ${ACTION_LABELS[p.action] || p.action}`);
      }
    }
    for (const f of state.forms) {
      const key = 'form:' + f.id;
      if (!announcedRequests.has(key)) {
        announcedRequests.add(key);
        ask = true;
        toast("L'agent attend une réponse à sa question.");
      }
    }

    if (ask) askAloud();

    if (state.awaiting) {
      if (!state.busy && hasFreshReply()) {
        onReplyReady();
        return;
      }
      // Filet de sécurité : le message a été reçu mais aucune réponse n'arrive.
      if (!state.busy) {
        const userMsg = [...state.messages].reverse().find((m) => m.role === 'user' && (m.time || 0) >= state.awaitingSince - 3000);
        if (userMsg && Date.now() - (userMsg.time || Date.now()) > 20000) {
          state.awaiting = false;
          if (state.voiceState === 'thinking') {
            onReplySpoken();
          }
          toast("Aucune réponse reçue de l'agent.", 'error');
          return;
        }
      }
      if (Date.now() - state.awaitingSince > 15 * 60 * 1000) {
        state.awaiting = false;
        if (state.voiceState === 'thinking') onReplySpoken();
      }
    } else if (wasBusy && !state.busy && state.voiceState === 'thinking') {
      // L'agent a fini sans que l'on attende (ex. relance manuelle)
      onReplyReady();
    }
  }

  function hasFreshReply() {
    const last = lastAssistant();
    if (!last || !last.completedAt) return false;
    return (last.time || 0) >= state.awaitingSince - 3000;
  }

  function findReply() {
    const last = lastAssistant();
    if (!last) return null;
    if (last.text && last.text.trim()) return last;
    // Parfois le dernier message assistant ne contient que des outils : on remonte au précédent texte du tour.
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const m = state.messages[i];
      if (m.role !== 'assistant') continue;
      if ((m.time || 0) < state.awaitingSince - 3000) break;
      if (m.text && m.text.trim()) return m;
    }
    return last;
  }

  function onReplyReady() {
    state.awaiting = false;
    state.busy = false;
    const reply = findReply();

    if (!state.autoSpeak || !HAS_TTS || state.muted) {
      onReplySpoken();
      return;
    }
    speakProgress(true);
    if (reply?.error) enqueueSpeech(`L'agent a rencontré une erreur : ${reply.error}`);
    else if (!reply) enqueueSpeech("Je n'ai pas reçu de réponse.");
    else if (!reply.text?.trim()) enqueueSpeech("C'est fait.");
    whenSpeechDone(onReplySpoken);
  }

  function onReplySpoken() {
    if (state.callMode) {
      setVoiceState('listening');
      startListening();
    } else if (state.voiceState !== 'idle') {
      setVoiceState('idle');
    }
  }

  // ─────────────────────────── Envoi de message ───────────────────────────

  async function sendMessage(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return;
    if (!state.sessionID) {
      toast("Aucune session active.", 'error');
      return;
    }
    stopSpeaking();

    state.muted = false;
    spokenChars.clear();
    // Ne pas relire la réponse précédente, même si elle arrive encore.
    for (const m of state.messages) if (m.role === 'assistant') spokenChars.set(m.id, Infinity);
    announcedTools.clear();
    state.awaiting = true;
    state.awaitingSince = Date.now();
    state.tempUser = text;
    setVoiceState('thinking');
    keepMic();
    lastTranscriptSig = '';
    renderMessages();
    scrollToBottom(true);

    try {
      await api(`/api/sessions/${encodeURIComponent(state.sessionID)}/prompt`, {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      pollSoon(150);
    } catch (err) {
      state.awaiting = false;
      state.tempUser = null;
      setVoiceState('idle');
      toast('Envoi impossible : ' + err.message, 'error');
    }
  }

  async function interruptAgent() {
    if (!state.sessionID || !state.busy) return;
    try {
      await api(`/api/sessions/${encodeURIComponent(state.sessionID)}/interrupt`, { method: 'POST', body: '{}' });
      toast("Interruption demandée.");
      pollSoon(100);
    } catch (err) {
      toast('Interruption impossible : ' + err.message, 'error');
    }
  }

  // ─────────────────────────── Synthèse vocale (TTS) ───────────────────────────

  function loadVoices() {
    if (!HAS_TTS) return;
    voices = window.speechSynthesis.getVoices() || [];
    renderVoiceSelect();
  }

  function voicesForLang() {
    const prefix = state.lang.slice(0, 2).toLowerCase();
    return voices.filter((v) => String(v.lang || '').toLowerCase().startsWith(prefix));
  }

  function renderVoiceSelect() {
    const list = voicesForLang();
    const previous = state.voiceURI;
    el.voiceSelect.innerHTML = '';
    el.voiceSelect.appendChild(new Option('Voix automatique', ''));
    for (const v of list.length ? list : voices) {
      el.voiceSelect.appendChild(new Option(`${v.name} (${v.lang})${v.default ? ' · défaut' : ''}`, v.voiceURI));
    }
    el.voiceSelect.value = previous && [...el.voiceSelect.options].some((o) => o.value === previous) ? previous : '';
  }

  function pickVoice() {
    if (state.voiceURI) {
      const chosen = voices.find((v) => v.voiceURI === state.voiceURI);
      if (chosen) return chosen;
    }
    const prefix = state.lang.slice(0, 2).toLowerCase();
    const exact = voices.filter((v) => String(v.lang || '').toLowerCase() === state.lang.toLowerCase());
    const loose = voicesForLang();
    const pool = exact.length ? exact : loose.length ? loose : voices;
    return (
      pool.find((v) => v.default) ||
      pool.find((v) => String(v.lang || '').toLowerCase().startsWith(prefix) && v.localService) ||
      pool.find((v) => String(v.lang || '').toLowerCase().startsWith(prefix)) ||
      pool[0] ||
      null
    );
  }

  /** Nettoie le Markdown pour une lecture naturelle. */
  function speechify(text) {
    return String(text || '')
      .replace(/```[\s\S]*?```/g, ' (bloc de code) ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/(^|\s)\*([^*\n]+)\*/g, '$1$2')
      .replace(/^\s*[-*•]\s+/gm, '')
      .replace(/^\s*\d+\.\s+/gm, '')
      .replace(/https?:\/\/\S+/g, 'lien')
      .replace(/[|_~>#]/g, ' ')
      .replace(/([.!?…:;,])\n+/g, '$1 ')
      .replace(/\n{2,}/g, '. ')
      .replace(/\n/g, ', ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function splitForSpeech(text, maxLen = 220) {
    const parts = text.match(/[^.!?…\n]+[.!?…]*\s*/g) || [text];
    const chunks = [];
    let cur = '';
    for (const p of parts) {
      if (cur && (cur + p).length > maxLen) {
        chunks.push(cur.trim());
        cur = p;
      } else {
        cur += p;
      }
      while (cur.length > maxLen * 1.7) {
        let idx = cur.lastIndexOf(' ', maxLen);
        if (idx <= 0) idx = maxLen;
        chunks.push(cur.slice(0, idx).trim());
        cur = cur.slice(idx);
      }
    }
    if (cur.trim()) chunks.push(cur.trim());
    return chunks.filter(Boolean);
  }

  function pumpSpeech() {
    if (speechActive) return;
    const chunk = speechQueue.shift();
    if (chunk === undefined) {
      currentUtterance = null;
      const done = speechDone;
      speechDone = null;
      if (done) done();
      else if (state.awaiting && state.voiceState === 'speaking') setVoiceState('thinking');
      return;
    }
    const run = speakRun;
    speechActive = true;
    recentSpeech = [...recentSpeech.slice(-11), normalize(chunk)];
    setVoiceState('speaking');
    const u = new SpeechSynthesisUtterance(chunk);
    u.lang = state.lang;
    u.rate = state.rate;
    const voice = pickVoice();
    if (voice) u.voice = voice;
    const next = () => {
      if (run !== speakRun) return;
      speechActive = false;
      lastSpeechEnd = Date.now();
      pumpSpeech();
    };
    u.onend = next;
    u.onerror = (e) => {
      if (e.error !== 'interrupted' && e.error !== 'canceled') next();
    };
    currentUtterance = u;
    window.speechSynthesis.resume();
    window.speechSynthesis.speak(u);
  }

  function enqueueSpeech(text) {
    if (!HAS_TTS) return;
    const clean = speechify(text);
    if (!clean || heard) return; // on ne parle pas par-dessus l'utilisateur
    if (!bargeAllowed()) releaseRecognition();
    speechQueue.push(...splitForSpeech(clean));
    pumpSpeech();
    keepMic();
  }

  function whenSpeechDone(callback) {
    speechDone = callback;
    pumpSpeech();
  }

  function speak(text, { onDone } = {}) {
    stopSpeaking();
    enqueueSpeech(text);
    whenSpeechDone(onDone);
  }

  function stopSpeaking() {
    speakRun++;
    currentUtterance = null;
    speechQueue = [];
    if (speechActive) lastSpeechEnd = Date.now();
    speechActive = false;
    speechDone = null;
    if (HAS_TTS) window.speechSynthesis.cancel();
  }

  /** Lit les phrases terminées du tour en cours, sans attendre la fin de la réponse. */
  function speakProgress(final = false) {
    if (!state.autoSpeak || state.muted || !HAS_TTS) return;
    for (const m of state.messages) {
      if (m.role !== 'assistant' || (m.time || 0) < state.awaitingSince - 3000) continue;
      const text = m.text || '';
      const from = spokenChars.get(m.id) || 0;
      let cut = text.length;
      if (!final && !m.completedAt) {
        cut = 0;
        // Le point d'une puce numérotée (« 2. ») ne termine pas une phrase.
        for (const match of text.matchAll(/(?<!(?:^|\n)\s*\d+)[.!?…](?=\s)|\n/g)) cut = match.index + 1;
        // Pour commencer à parler plus tôt, la toute première lecture s'arrête aussi à une virgule.
        if (!cut && !from) {
          const comma = /^[\s\S]{30,}?[,;:](?=\s)/.exec(text);
          if (comma) cut = comma[0].length;
        }
        // Ne jamais couper à l'intérieur d'un bloc de code.
        if ((text.slice(0, cut).split('```').length - 1) % 2) continue;
      }
      if (cut <= from) continue;
      spokenChars.set(m.id, cut);
      enqueueSpeech(text.slice(from, cut).trim());
    }
  }

  const TOOL_PHRASES = {
    shell: 'Je lance une commande.',
    bash: 'Je lance une commande.',
    read: 'Je lis tes fichiers.',
    glob: 'Je cherche dans le projet.',
    grep: 'Je cherche dans le projet.',
    write: "J'écris un fichier.",
    edit: 'Je modifie le code.',
    patch: 'Je modifie le code.',
    websearch: 'Je cherche sur le web.',
    webfetch: 'Je consulte une page web.',
  };

  function announceTools() {
    if (!state.autoSpeak || !state.announce || state.muted || !state.lang.startsWith('fr')) return;
    for (const m of state.messages) {
      if (m.role !== 'assistant' || (m.time || 0) < state.awaitingSince - 3000) continue;
      for (const t of m.tools || []) {
        const phrase = TOOL_PHRASES[t.name];
        if (!phrase || t.status !== 'running' || announcedTools.has(phrase)) continue;
        announcedTools.add(phrase);
        enqueueSpeech(phrase);
      }
    }
  }

  // ─────────────────────────── Sons et niveau du micro ───────────────────────────

  function beep(frequency) {
    try {
      audioCtx = audioCtx || new AudioContext();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.15);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.16);
    } catch {
      /* audio indisponible */
    }
  }

  async function startMeter() {
    if (meter || !navigator.mediaDevices?.getUserMedia) return;
    const current = (meter = {});
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (meter !== current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      current.stream = stream;
      audioCtx = audioCtx || new AudioContext();
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      current.source = audioCtx.createMediaStreamSource(stream);
      current.source.connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const draw = () => {
        if (meter !== current) return;
        analyser.getByteTimeDomainData(data);
        const rms = Math.sqrt(data.reduce((sum, v) => sum + (v - 128) ** 2, 0) / data.length) / 128;
        el.micBtn.style.setProperty('--level', Math.min(1, rms * 6).toFixed(2));
        requestAnimationFrame(draw);
      };
      draw();
    } catch {
      /* pas d'accès au micro : l'animation reste fixe */
    }
  }

  function stopMeter() {
    if (!meter) return;
    meter.source?.disconnect();
    meter.stream?.getTracks().forEach((t) => t.stop());
    meter = null;
    el.micBtn.style.setProperty('--level', 0);
  }

  // ─────────────────────────── Commandes et réponses vocales ───────────────────────────

  const normalize = (text) =>
    String(text)
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();

  function backToWork() {
    releaseRecognition();
    afterCommand();
    pollSoon(150);
  }

  async function replyPermission(permission, decision) {
    await api(`/api/sessions/${encodeURIComponent(state.sessionID)}/permission/${encodeURIComponent(permission.id)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
    state.permissions = state.permissions.filter((x) => x.id !== permission.id);
    renderPending();
  }

  /** Répond à voix haute à une question à un seul champ. Renvoie false si l'écran est nécessaire. */
  async function replyForm(form, spoken) {
    const fields = (form.fields || []).filter((f) => !f.hidden);
    if (fields.length !== 1) return false;
    const field = fields[0];
    const said = normalize(spoken);
    let value = null;
    if (field.options?.length) {
      const index = ['un', 'deux', 'trois', 'quatre', 'cinq'].findIndex((n) => said === n || said === `option ${n}`);
      const option =
        field.options.find((o) => normalize(o.label || o.value) === said) ||
        field.options[index] ||
        field.options[Number(said.replace('option ', '')) - 1];
      if (option) value = field.type === 'multiselect' ? [option.value] : option.value;
    } else if (field.type === 'string') value = spoken;
    else if (field.type === 'boolean' && (said === 'oui' || said === 'non')) value = said === 'oui';
    if (value === null) return false;
    await api(`/api/sessions/${encodeURIComponent(state.sessionID)}/form/${encodeURIComponent(form.id)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ answer: { [field.key]: value } }),
    });
    state.forms = state.forms.filter((f) => f.id !== form.id);
    renderPending();
    return true;
  }

  async function handleUtterance(text) {
    const said = normalize(text);

    if (['raccroche', 'raccrocher', 'fin de l appel'].includes(said)) return hangUp();
    if (['stop', 'arrete', 'arrete toi', 'annule'].includes(said)) {
      state.muted = true;
      stopSpeaking();
      if (state.busy) await interruptAgent();
      return afterCommand();
    }

    try {
      const permission = state.permissions[0];
      if (permission) {
        // Phrases exactes uniquement, et jamais « toujours » à la voix.
        if (said === 'autorise' || said === 'j autorise') await replyPermission(permission, 'once');
        else if (said === 'refuse' || said === 'je refuse') await replyPermission(permission, 'reject');
        else return say('Dis « autorise » ou « refuse ».');
        return backToWork();
      }
      if (state.forms[0]) {
        if (await replyForm(state.forms[0], text)) return backToWork();
        return say("Je n'ai pas compris. Répète, ou réponds à l'écran.");
      }
    } catch (err) {
      toast('Réponse impossible : ' + err.message, 'error');
      return afterCommand();
    }

    if (said === 'nouvelle session') {
      await createSession();
      return say('Nouvelle session.');
    }
    if (said === 'repete') return say(findReply()?.text || "Je n'ai encore rien à répéter.");

    sendMessage(text);
  }

  function afterCommand() {
    if (state.busy || state.awaiting) setVoiceState('thinking');
    else onReplySpoken();
  }

  function say(text) {
    if (!HAS_TTS || !state.autoSpeak) toast(text);
    else enqueueSpeech(text);
    whenSpeechDone(() => {
      if (state.callMode) startListening();
      else setVoiceState(state.awaiting ? 'thinking' : 'idle');
    });
  }

  /** Lit à voix haute une demande de l'agent, puis écoute la réponse. */
  function askAloud() {
    if (!state.callMode) return;
    const permission = state.permissions[0];
    const form = state.forms[0];
    if (permission) {
      say(`J'ai besoin d'une autorisation : ${ACTION_LABELS[permission.action] || permission.action}. Dis « autorise » ou « refuse ».`);
    } else if (form) {
      const field = (form.fields || []).find((f) => !f.hidden);
      const options = (field?.options || []).map((o, i) => `${i + 1} : ${o.label || o.value}`).join('. ');
      say(`J'ai une question. ${field?.title || form.title || ''}. ${options}`);
    }
  }

  // ─────────────────────────── Reconnaissance vocale (STT) ───────────────────────────

  function showInterim(text) {
    if (!text) {
      hideInterim();
      return;
    }
    el.interimText.textContent = text;
    el.interim.classList.remove('hidden');
  }

  function hideInterim() {
    el.interim.classList.add('hidden');
    el.interimText.textContent = '';
  }

  // Le micro reste ouvert pendant l'appel, y compris quand l'agent parle (coupure de parole).
  const SILENCE_MS = 700; // silence qui marque la fin d'une phrase
  const ECHO_MS = 1500; // la reconnaissance peut restituer la voix de synthèse avec retard
  const INTERRUPT_WORDS = ['stop', 'arrete', 'attends', 'attend', 'wait'];

  /** Mots entendus qui ne viennent pas de ce que l'agent vient de dire. */
  function novelWords(text) {
    const said = new Set(recentSpeech.join(' ').split(' '));
    return normalize(text)
      .split(' ')
      .filter((w) => w.length > 1 && !said.has(w));
  }

  const isUserVoice = (text) => {
    const words = novelWords(text);
    return words.length >= 2 || words.some((w) => INTERRUPT_WORDS.includes(w));
  };

  const echoPossible = () => speechActive || Date.now() - lastSpeechEnd < ECHO_MS;

  // Pendant une demande d'autorisation ou une question, on n'écoute qu'après : sa propre voix ne doit pas répondre.
  const bargeAllowed = () => state.callMode && state.bargeIn && !state.permissions.length && !state.forms.length;

  function releaseRecognition() {
    clearTimeout(silenceTimer);
    heard = '';
    hideInterim();
    if (!recognition) return;
    const rec = recognition;
    recognition = null;
    rec.onstart = rec.onresult = rec.onerror = rec.onend = null;
    try {
      rec.abort();
    } catch {
      /* ignore */
    }
  }

  function startListening() {
    if (!SR) {
      toast('La reconnaissance vocale nécessite Chrome ou Edge. Le texte reste disponible.', 'error');
      return;
    }
    if (!state.sessionID) return;
    if (state.voiceState === 'speaking') stopSpeaking();
    setVoiceState('listening');
    openMic();
  }

  /** Rouvre le micro pendant un appel sans changer l'état affiché. */
  function keepMic() {
    if (!state.callMode) return;
    if (state.voiceState === 'speaking' && !bargeAllowed()) return;
    openMic();
  }

  function openMic() {
    if (recognition || !SR) return;
    const rec = new SR();
    recognition = rec;
    rec.lang = state.lang;
    rec.interimResults = true;
    rec.continuous = true;
    rec.maxAlternatives = 1;

    const echoes = new Set();
    let gotError = null;

    rec.onresult = (event) => {
      if (recognition !== rec) return;
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = event.results[i][0]?.transcript || '';
        if (echoPossible() && !isUserVoice(transcript)) echoes.add(i);
        else echoes.delete(i);
      }
      let text = '';
      for (let i = 0; i < event.results.length; i++) {
        if (!echoes.has(i)) text += event.results[i][0]?.transcript || '';
      }
      text = text.trim();
      if (!text) return;

      if (speechActive) {
        // L'utilisateur prend la parole : la voix se tait immédiatement.
        if (state.awaiting) state.muted = true;
        stopSpeaking();
        setVoiceState('listening');
      }
      heard = text;
      showInterim(text);
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(flushHeard, SILENCE_MS);
    };

    rec.onerror = (event) => {
      if (recognition !== rec) return;
      gotError = event.error || 'unknown';
      if (gotError === 'aborted' || gotError === 'no-speech') return;
      const messages = {
        'not-allowed': 'Accès au micro refusé. Autorise le microphone dans le navigateur puis réessaie.',
        'service-not-allowed': 'Service de reconnaissance vocale indisponible dans ce navigateur.',
        'audio-capture': 'Aucun microphone détecté.',
        network: 'Reconnaissance vocale : problème réseau.',
        'language-not-supported': 'Langue non prise en charge par la reconnaissance vocale.',
      };
      toast(messages[gotError] || `Erreur micro : ${gotError}`, 'error');
    };

    rec.onend = () => {
      if (recognition !== rec) return;
      recognition = null;
      if (heard) {
        flushHeard();
        return;
      }
      const recoverable = !gotError || gotError === 'no-speech' || gotError === 'aborted';
      if (state.callMode && recoverable) {
        // Le navigateur ferme le micro après un silence : on le rouvre.
        setTimeout(keepMic, 300);
        return;
      }
      if (!recoverable) {
        state.callMode = false;
        updateCallUI();
      }
      if (state.voiceState === 'listening') setVoiceState('idle');
    };

    try {
      rec.start();
    } catch (err) {
      recognition = null;
      toast('Micro indisponible : ' + err.message, 'error');
      setVoiceState('idle');
    }
  }

  async function flushHeard() {
    let text = heard;
    releaseRecognition();
    if (!text) return;
    const fresh = novelWords(text);
    // Un « stop » entouré d'un reste d'écho doit rester une commande.
    if (fresh.length <= 2 && fresh.some((w) => w === 'stop' || w === 'arrete')) text = 'stop';
    // Pendant que l'agent travaille, un mot isolé est le plus souvent un bruit.
    const noise =
      state.callMode &&
      (state.busy || state.awaiting) &&
      !state.permissions.length &&
      !state.forms.length &&
      !normalize(text).includes(' ') &&
      !['stop', 'arrete', 'annule', 'raccroche'].includes(normalize(text));
    if (!noise) await handleUtterance(text);
    keepMic();
  }

  function onMicClick() {
    if (state.voiceState === 'listening') {
      if (state.callMode) {
        // En appel : le micro reste ouvert, on ne coupe pas la boucle.
        return;
      }
      if (recognition) {
        try {
          recognition.stop(); // finalise la phrase en cours
        } catch {
          /* ignore */
        }
      }
      return;
    }
    if (state.voiceState === 'thinking' && !state.permissions.length && !state.forms.length) {
      toast("L'agent réfléchit encore… appuie à nouveau pour interrompre.");
      // Deuxième appui pendant la réflexion = interrompre
      if (state.busy) interruptAgent();
      return;
    }
    if (state.voiceState === 'speaking') {
      stopSpeaking();
      // Pendant que l'agent travaille, le micro coupe seulement la voix.
      if (state.awaiting && !state.permissions.length && !state.forms.length) {
        state.muted = true;
        setVoiceState('thinking');
        return;
      }
    }
    startListening();
  }

  // ─────────────────────────── Mode appel ───────────────────────────

  function updateCallUI() {
    el.callBtn.dataset.active = String(state.callMode);
    el.callBtnText.textContent = state.callMode ? 'Raccrocher' : "Démarrer l'appel";
    el.callBtn.title = state.callMode ? 'Terminer l\'appel (Échap)' : 'Démarrer un appel mains libres';
  }

  function toggleCall() {
    if (state.callMode) {
      hangUp();
      return;
    }
    if (!SR) {
      toast('La voix nécessite Chrome ou Edge. Tu peux toujours écrire en texte.', 'error');
      return;
    }
    state.callMode = true;
    updateCallUI();
    startListening();
  }

  function hangUp() {
    state.callMode = false;
    if (state.awaiting) state.muted = true;
    updateCallUI();
    stopSpeaking();
    releaseRecognition();
    if (state.voiceState === 'listening' || state.voiceState === 'speaking') {
      setVoiceState(state.awaiting ? 'thinking' : 'idle');
    }
  }

  // ─────────────────────────── État de la voix (UI) ───────────────────────────

  const STATUS_TEXT = {
    idle: 'Prêt',
    listening: "À l'écoute…",
    thinking: 'Réflexion…',
    speaking: 'Répond…',
  };

  function setVoiceState(next) {
    if (next === 'listening') {
      if (state.voiceState !== 'listening') beep(660);
      startMeter();
    } else stopMeter();
    state.voiceState = next;
    el.micBtn.dataset.state = next;
    el.statusPill.dataset.state = next;
    el.micBtn.title =
      next === 'listening'
        ? 'À l\'écoute… (Espace pour arrêter)'
        : next === 'thinking'
        ? "L'agent travaille… (Espace pour interrompre)"
        : next === 'speaking'
        ? 'Réponse en cours… (Espace pour couper la voix)'
        : 'Parler (Espace)';
    let text = STATUS_TEXT[next] || 'Prêt';
    if (next === 'thinking' && (state.busy || state.awaiting)) text = "L'agent travaille…";
    el.statusText.textContent = text;
    document.body.dataset.voice = next;
  }

  // ─────────────────────────── Réglages ───────────────────────────

  function applySettingsToUI() {
    if (![...el.langSelect.options].some((o) => o.value === state.lang)) state.lang = 'fr-FR';
    el.langSelect.value = state.lang;
    el.rateRange.value = String(state.rate);
    el.rateValue.textContent = `${Number(state.rate).toFixed(2)}×`;
    el.autoSpeakToggle.checked = Boolean(state.autoSpeak);
    el.announceToggle.checked = Boolean(state.announce);
    el.bargeToggle.checked = Boolean(state.bargeIn);
    renderVoiceSelect();
  }

  function bindSettings() {
    el.langSelect.addEventListener('change', () => {
      state.lang = el.langSelect.value;
      LS.set('lang', state.lang);
      renderVoiceSelect();
    });

    el.voiceSelect.addEventListener('change', () => {
      state.voiceURI = el.voiceSelect.value;
      LS.set('voiceURI', state.voiceURI);
    });

    el.rateRange.addEventListener('input', () => {
      state.rate = Number(el.rateRange.value);
      LS.set('rate', state.rate);
      el.rateValue.textContent = `${state.rate.toFixed(2)}×`;
    });

    el.bargeToggle.addEventListener('change', () => {
      state.bargeIn = el.bargeToggle.checked;
      LS.set('bargeIn', state.bargeIn);
      if (!state.bargeIn && state.voiceState === 'speaking') releaseRecognition();
    });

    el.announceToggle.addEventListener('change', () => {
      state.announce = el.announceToggle.checked;
      LS.set('announce', state.announce);
    });

    el.autoSpeakToggle.addEventListener('change', () => {
      state.autoSpeak = el.autoSpeakToggle.checked;
      LS.set('autoSpeak', state.autoSpeak);
      if (!state.autoSpeak && state.voiceState === 'speaking') stopSpeaking();
    });
  }

  // ─────────────────────────── Événements ───────────────────────────

  function bindEvents() {
    bindSettings();
    el.keyForm.addEventListener('submit', onKeySubmit);

    el.micBtn.addEventListener('click', onMicClick);
    el.callBtn.addEventListener('click', toggleCall);

    el.textForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = el.textInput.value.trim();
      if (!text) return;
      el.textInput.value = '';
      sendMessage(text);
    });

    el.sessionSelect.addEventListener('change', async () => {
      const id = el.sessionSelect.value;
      if (id && id !== state.sessionID) {
        hangUp();
        await openSession(id);
      }
    });

    el.newSessionBtn.addEventListener('click', async () => {
      hangUp();
      await createSession();
    });

    el.modelSelect.addEventListener('change', onModelChange);
    el.variantSelect.addEventListener('change', onVariantChange);

    el.bannerClose.addEventListener('click', () => el.banner.classList.add('hidden'));

    document.querySelectorAll('.chip').forEach((chip) => {
      chip.addEventListener('click', () => sendMessage(chip.dataset.prompt || chip.textContent));
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.callMode) {
        hangUp();
        return;
      }
      if (e.code !== 'Space') return;
      const target = e.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.tagName === 'BUTTON' || target.isContentEditable)) {
        return;
      }
      e.preventDefault();
      onMicClick();
    });

    window.addEventListener('beforeunload', () => {
      stopSpeaking();
      releaseRecognition();
    });
  }

  // ─────────────────────────── Démarrage ───────────────────────────

  async function init() {
    cacheElements();
    bindEvents();
    updateCallUI();
    setVoiceState('idle');

    if (HAS_TTS) {
      loadVoices();
      window.speechSynthesis.onvoiceschanged = loadVoices;
      setTimeout(loadVoices, 600);
    } else {
      showBanner("La synthèse vocale n'est pas disponible dans ce navigateur. Utilise Chrome ou Edge pour la voix.", 'warn');
    }
    if (!SR) {
      showBanner('Reconnaissance vocale indisponible dans ce navigateur — utilise Chrome ou Edge pour parler (le texte fonctionne partout).', 'warn');
    }

    applySettingsToUI();

    await refreshHealth();
    if (!state.connected) {
      showBanner(`Serveur OpenCode injoignable : ${state.health?.error || 'inconnu'}. Démarre OpenCode puis recharge la page.`, 'error');
    }

    loadIntegrations();
    await Promise.all([loadModels(), loadSessions()]);

    if (state.connected) {
      await chooseInitialSession();
    }
    setVoiceState('idle');
    pollSoon(250);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
