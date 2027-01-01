#!/usr/bin/env node
/**
 * OpenCode Voice — serveur local.
 *
 * Sert l'interface vocale (public/) et relaie les appels vers le serveur
 * OpenCode déjà en cours d'exécution sur la machine (service d'arrière-plan).
 *
 * Zéro dépendance : Node >= 20 uniquement.
 *
 * Variables d'environnement (toutes optionnelles) :
 *   PORT                  port d'écoute de l'interface (défaut 3456)
 *   OPENCODE_URL          URL du serveur OpenCode (sinon détectée via `opencode service status`)
 *   OPENCODE_PASSWORD     mot de passe du serveur (sinon lu dans ~/.config/opencode/service.json)
 *   OPENCODE_VOICE_DIR    dossier de travail des sessions (défaut : dossier courant)
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3456);
// Écoute locale uniquement : l'interface n'a pas d'authentification et pilote un agent qui exécute des commandes.
const HOST = '127.0.0.1';
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const PROJECT_DIR = path.resolve(process.env.OPENCODE_VOICE_DIR || process.cwd());
const DEFAULT_TITLE = 'Appel vocal';
const VOICE_STYLE =
  'Consigne : tu es en conversation vocale. Réponds dans la langue de l’utilisateur, en une à trois phrases courtes et naturelles, ' +
  'sans liste, tableau, titre ni bloc de code, sauf si on te demande plus de détails. Les tâches demandées restent à faire entièrement.';
const styledSessions = new Set();

// ---------------------------------------------------------------------------
// Connexion au serveur OpenCode
// ---------------------------------------------------------------------------

let connection = null; // { url, password }

function readServicePassword() {
  const candidates = [
    path.join(os.homedir(), '.config', 'opencode', 'service.json'),
    ...(process.env.XDG_CONFIG_HOME
      ? [path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'service.json')]
      : []),
  ];
  for (const file of candidates) {
    try {
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (json && typeof json.password === 'string' && json.password) return json.password;
    } catch {
      /* fichier absent ou illisible : on essaie le suivant */
    }
  }
  return null;
}

function detectServiceUrl() {
  return new Promise((resolve) => {
    exec('opencode service status', { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
      const out = `${stdout || ''}\n${stderr || ''}`;
      const match = out.match(/https?:\/\/[^\s"'<>]+/);
      resolve(match ? match[0].replace(/[.,;]+$/, '') : null);
    });
  });
}

async function resolveConnection(force = false) {
  if (connection && !force) return connection;

  const url = (process.env.OPENCODE_URL || '').replace(/\/+$/, '') || (await detectServiceUrl());
  if (!url) {
    throw new Error(
      "Impossible de trouver le serveur OpenCode. Lance `opencode` une première fois ou définis OPENCODE_URL."
    );
  }
  const password = process.env.OPENCODE_PASSWORD || readServicePassword() || '';
  connection = { url, password };
  return connection;
}

/** Appel HTTP authentifié au serveur OpenCode. Retente une fois après reconnexion si 401. */
async function oc(pathname, { method = 'GET', body, signal } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const conn = await resolveConnection(attempt > 0);
    const headers = {
      Authorization: 'Basic ' + Buffer.from(`opencode:${conn.password}`).toString('base64'),
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res;
    try {
      res = await fetch(conn.url + pathname, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch (err) {
      if (attempt === 0) {
        connection = null;
        continue;
      }
      throw new Error(`Serveur OpenCode injoignable (${conn.url}) : ${err.message}`);
    }

    if (res.status === 401 && attempt === 0) {
      connection = null;
      continue;
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const msg = (data && (data.message || data._tag || data.error)) || `HTTP ${res.status}`;
      const error = new Error(String(msg));
      error.status = res.status;
      throw error;
    }
    return data;
  }
  throw new Error('Échec de connexion au serveur OpenCode');
}

// ---------------------------------------------------------------------------
// Normalisation des données OpenCode
// ---------------------------------------------------------------------------

function normalizeMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;

  if (raw.type === 'user') {
    return {
      id: raw.id,
      role: 'user',
      text: typeof raw.text === 'string' ? raw.text : '',
      time: raw.time?.created ?? null,
    };
  }

  if (raw.type === 'assistant') {
    const content = Array.isArray(raw.content) ? raw.content : [];
    const texts = [];
    const tools = [];
    let reasoning = '';
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
      else if (part.type === 'reasoning' && typeof part.text === 'string') reasoning += part.text;
      else if (part.type === 'tool') {
        const st = part.state || {};
        tools.push({
          id: part.id || null,
          name: part.name || 'outil',
          status: st.status || (part.executed ? 'completed' : 'running'),
          title: st.title || null,
          input: summarizeInput(st.input),
        });
      }
    }
    return {
      id: raw.id,
      role: 'assistant',
      text: texts.join('\n\n').trim(),
      reasoning: reasoning || null,
      tools,
      time: raw.time?.created ?? null,
      completedAt: raw.time?.completed ?? null,
      streaming: raw.time?.completed == null && !raw.finish,
      agent: raw.agent || null,
      model: raw.model || null,
      error: raw.error ? String(raw.error.message || raw.error.name || raw.error) : null,
    };
  }

  return null;
}

function summarizeInput(input) {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.command === 'string') return input.command.slice(0, 160);
  if (typeof input.filePath === 'string') return input.filePath;
  if (typeof input.path === 'string') return input.path;
  if (typeof input.pattern === 'string') return input.pattern;
  if (typeof input.url === 'string') return input.url;
  return null;
}

function isFreeModel(model) {
  const cost = Array.isArray(model.cost) ? model.cost : [];
  if (cost.length === 0) return /free/i.test(model.name || model.id || '');
  return cost.every((c) => Number(c?.input || 0) === 0 && Number(c?.output || 0) === 0);
}

function normalizeModel(m) {
  return {
    providerID: m.providerID,
    id: m.modelID || m.id,
    name: m.name || m.id,
    free: isFreeModel(m),
    variants: Array.isArray(m.variants) ? m.variants.map((v) => v.id) : [],
  };
}

function normalizeSession(s) {
  return {
    id: s.id,
    title: s.title || 'Sans titre',
    agent: s.agent || null,
    model: s.model || null,
    updated: s.time?.updated ?? s.time?.created ?? null,
    created: s.time?.created ?? null,
    directory: s.location?.directory ?? null,
  };
}

// ---------------------------------------------------------------------------
// Helpers HTTP
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Corps de requête trop volumineux'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('JSON invalide'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Introuvable');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

function sessionPath(id, suffix = '') {
  return `/api/session/${encodeURIComponent(id)}${suffix}`;
}

// ---------------------------------------------------------------------------
// Routes API
// ---------------------------------------------------------------------------

const routes = [
  // --- Santé / connexion ---------------------------------------------------
  {
    method: 'GET',
    pattern: /^\/api\/health$/,
    handler: async () => {
      try {
        const [info, defaults] = await Promise.all([oc('/api/info'), oc('/api/model/default').catch(() => null)]);
        return {
          ok: true,
          version: info?.version || null,
          url: info?.urls?.[0] || connection?.url || null,
          directory: PROJECT_DIR,
          defaultModel: defaults?.data ? normalizeModel(defaults.data) : null,
        };
      } catch (err) {
        return { ok: false, error: err.message, directory: PROJECT_DIR };
      }
    },
  },

  // --- Modèles -------------------------------------------------------------
  {
    method: 'GET',
    pattern: /^\/api\/models$/,
    handler: async () => {
      const [models, providers] = await Promise.all([
        oc('/api/model'),
        oc('/api/provider').catch(() => ({ data: [] })),
      ]);
      const providerNames = Object.fromEntries((providers?.data || []).map((p) => [p.id, p.name || p.id]));
      const list = (models?.data || [])
        .filter((m) => m.enabled !== false)
        .map((m) => ({ ...normalizeModel(m), providerName: providerNames[m.providerID] || m.providerID }));
      return { models: list };
    },
  },

  // --- Clés API ------------------------------------------------------------
  {
    method: 'GET',
    pattern: /^\/api\/integrations$/,
    handler: async () => {
      const data = await oc('/api/integration');
      const integrations = (data?.data || [])
        // Seuls les fournisseurs qui ne demandent rien d'autre que la clé.
        .filter((i) => i.methods.some((m) => m.type === 'key' && !m.form))
        .map((i) => ({ id: i.id, name: i.name, connected: i.connections.length > 0 }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return { integrations };
    },
  },
  {
    // La clé est transmise à OpenCode, qui l'enregistre ; elle n'est ni conservée ni journalisée ici.
    method: 'POST',
    pattern: /^\/api\/integrations\/([^/]+)\/key$/,
    handler: async (req, url, [id]) => {
      const body = await readJsonBody(req);
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      if (!key) throw Object.assign(new Error('Clé vide'), { status: 400 });
      await oc(`/api/integration/${encodeURIComponent(id)}/connect/key`, { method: 'POST', body: { key } });
      return { ok: true };
    },
  },

  // --- Sessions ------------------------------------------------------------
  {
    method: 'GET',
    pattern: /^\/api\/sessions$/,
    handler: async (req, url) => {
      const limit = Math.min(Number(url.searchParams.get('limit') || 40), 100);
      const query = new URLSearchParams({ order: 'desc', limit: String(limit), directory: PROJECT_DIR });
      const data = await oc(`/api/session?${query}`);
      return { sessions: (data?.data || []).map(normalizeSession) };
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions$/,
    handler: async (req) => {
      const body = await readJsonBody(req);
      const payload = {
        title: body.title || DEFAULT_TITLE,
        location: { directory: PROJECT_DIR },
      };
      if (body.model?.providerID && body.model?.id) {
        payload.model = { providerID: body.model.providerID, id: body.model.id };
        if (body.model.variant) payload.model.variant = body.model.variant;
      }
      const data = await oc('/api/session', { method: 'POST', body: payload });
      return { session: normalizeSession(data.data) };
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/sessions\/([^/]+)\/messages$/,
    handler: async (req, url, [id]) => {
      const limit = Math.min(Number(url.searchParams.get('limit') || 80), 200);
      const data = await oc(`${sessionPath(id, '/message')}?order=desc&limit=${limit}`);
      const messages = (data?.data || []).map(normalizeMessage).filter(Boolean).reverse();
      return { messages };
    },
  },
  {
    // État consolidé pour le polling live : messages, activité, permissions, formulaires.
    method: 'GET',
    pattern: /^\/api\/sessions\/([^/]+)\/live$/,
    handler: async (req, url, [id]) => {
      const limit = Math.min(Number(url.searchParams.get('limit') || 80), 200);
      const [active, msgs, permissions, forms] = await Promise.all([
        oc('/api/session/active').catch(() => ({ data: {} })),
        oc(`${sessionPath(id, '/message')}?order=desc&limit=${limit}`),
        oc(sessionPath(id, '/permission')).catch(() => ({ data: [] })),
        oc(sessionPath(id, '/form')).catch(() => ({ data: [] })),
      ]);
      const busy = Boolean(active?.data && active.data[id]);
      const messages = (msgs?.data || []).map(normalizeMessage).filter(Boolean).reverse();
      return {
        busy,
        busyType: busy ? active.data[id]?.type || 'running' : null,
        messages,
        permissions: permissions?.data || [],
        forms: forms?.data || [],
      };
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([^/]+)\/prompt$/,
    handler: async (req, url, [id]) => {
      const body = await readJsonBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) throw Object.assign(new Error('Texte vide'), { status: 400 });
      if (!styledSessions.has(id)) {
        await oc(sessionPath(id, '/synthetic'), {
          method: 'POST',
          body: { text: VOICE_STYLE, description: 'Mode vocal : réponses courtes', resume: false },
        });
        styledSessions.add(id);
      }
      await oc(sessionPath(id, '/prompt'), {
        method: 'POST',
        body: { text, ...(body.metadata ? { metadata: body.metadata } : {}) },
      });
      return { ok: true };
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([^/]+)\/interrupt$/,
    handler: async (req, url, [id]) => {
      await oc(sessionPath(id, '/interrupt'), { method: 'POST', body: {} });
      return { ok: true };
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([^/]+)\/model$/,
    handler: async (req, url, [id]) => {
      const body = await readJsonBody(req);
      if (!body.model?.providerID || !body.model?.id) {
        throw Object.assign(new Error('Modèle invalide'), { status: 400 });
      }
      const model = { providerID: body.model.providerID, id: body.model.id };
      if (body.model.variant) model.variant = body.model.variant;
      await oc(sessionPath(id, '/model'), { method: 'POST', body: { model } });
      return { ok: true };
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([^/]+)\/permission\/([^/]+)\/reply$/,
    handler: async (req, url, [id, requestID]) => {
      const body = await readJsonBody(req);
      const decision = body.decision;
      if (!['once', 'always', 'reject'].includes(decision)) {
        throw Object.assign(new Error('Décision invalide'), { status: 400 });
      }
      await oc(sessionPath(id, `/permission/${encodeURIComponent(requestID)}/reply`), {
        method: 'POST',
        body: { decision },
      });
      return { ok: true };
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([^/]+)\/form\/([^/]+)\/reply$/,
    handler: async (req, url, [id, formID]) => {
      const body = await readJsonBody(req);
      await oc(sessionPath(id, `/form/${encodeURIComponent(formID)}/reply`), {
        method: 'POST',
        body: { answer: body.answer || {} },
      });
      return { ok: true };
    },
  },
];

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  for (const route of routes) {
    if (route.method !== req.method) continue;
    const match = pathname.match(route.pattern);
    if (!match) continue;
    try {
      const params = match.slice(1).map(decodeURIComponent);
      // « .. » encodé resterait un segment de chemin une fois transmis à OpenCode.
      if (params.some((p) => !/^(?!\.+$)[\w.-]+$/.test(p))) {
        throw Object.assign(new Error('Identifiant invalide'), { status: 400 });
      }
      const result = await route.handler(req, url, params);
      sendJson(res, 200, result);
    } catch (err) {
      const status = err.status || (err.name === 'AbortError' ? 499 : 502);
      sendJson(res, status, { error: err.message || 'Erreur inconnue' });
    }
    return;
  }
  sendJson(res, 404, { error: 'Route inconnue' });
}

// ---------------------------------------------------------------------------
// Serveur
// ---------------------------------------------------------------------------

/** Bloque les requêtes venant d'autres sites (CSRF) et le DNS rebinding. */
function isTrustedRequest(req) {
  const { host, origin } = req.headers;
  if (!ALLOWED_HOSTS.has(host)) return false;
  if (origin && origin !== `http://${host}`) return false;
  if (req.method === 'POST' && !/^application\/json\b/i.test(req.headers['content-type'] || '')) return false;
  return true;
}

const server = http.createServer((req, res) => {
  if (!isTrustedRequest(req)) {
    sendJson(res, 403, { error: 'Requête refusée' });
    return;
  }

  let url;
  let pathname;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendJson(res, 400, { error: 'URL invalide' });
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Méthode non autorisée');
    return;
  }
  serveStatic(res, pathname);
});

server.listen(PORT, HOST, async () => {
  const addr = `http://${HOST}:${PORT}`;
  console.log('');
  console.log('  ┌──────────────────────────────────────────────────┐');
  console.log('  │            OpenCode Voice — en ligne             │');
  console.log('  └──────────────────────────────────────────────────┘');
  console.log(`   Interface : ${addr}`);
  console.log(`   Projet    : ${PROJECT_DIR}`);
  try {
    const [info, conn] = await Promise.all([oc('/api/info'), resolveConnection()]);
    console.log(`   OpenCode  : v${info?.version || '?'} — ${conn.url}`);
    console.log('   Ouvre l\'interface dans Chrome ou Edge, puis clique sur le micro.');
  } catch (err) {
    console.log(`   OpenCode  : ⚠ ${err.message}`);
    console.log('   Démarre OpenCode (ou définis OPENCODE_URL / OPENCODE_PASSWORD), puis recharge la page.');
  }
  console.log('');
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
