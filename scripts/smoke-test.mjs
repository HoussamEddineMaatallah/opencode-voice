#!/usr/bin/env node
/**
 * Test de fumée de bout en bout : crée une session de test, envoie un prompt,
 * attend la réponse comme le fait l'interface, puis supprime la session.
 *
 * Usage : node scripts/smoke-test.mjs [http://127.0.0.1:3456]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = (process.argv[2] || 'http://127.0.0.1:3456').replace(/\/+$/, '');

async function local(pathname, options = {}) {
  const res = await fetch(BASE + pathname, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${options.method || 'GET'} ${pathname} → ${res.status} ${data?.error || ''}`);
  return data;
}

function readServicePassword() {
  const file = path.join(os.homedir(), '.config', 'opencode', 'service.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).password || '';
  } catch {
    return '';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const health = await local('/api/health');
if (!health.ok) {
  console.error('✗ OpenCode injoignable :', health.error);
  process.exit(1);
}
console.log(`✓ santé : OpenCode v${health.version} — ${health.url}`);

const models = await local('/api/models');
console.log(`✓ modèles : ${models.models.length} (${models.models.filter((m) => m.free).length} gratuits)`);

const health2 = await local('/api/health');
const model = health2.defaultModel;

const { session } = await local('/api/sessions', {
  method: 'POST',
  body: JSON.stringify({ title: 'Test vocal (smoke)', model: model ? { providerID: model.providerID, id: model.id } : undefined }),
});
console.log(`✓ session créée : ${session.id}`);

try {
  const awaitingSince = Date.now();
  await local(`/api/sessions/${encodeURIComponent(session.id)}/prompt`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Réponds en une seule phrase courte : dis bonjour et donne le résultat de 2+2.' }),
  });

  let reply = null;
  let sawBusy = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await sleep(700);
    const live = await local(`/api/sessions/${encodeURIComponent(session.id)}/live`);
    if (live.busy) sawBusy = true;
    const last = live.messages[live.messages.length - 1];
    if (!live.busy && last?.role === 'assistant' && last.completedAt && (last.time || 0) >= awaitingSince - 3000) {
      reply = last;
      break;
    }
  }

  if (!reply) {
    console.error('✗ aucune réponse reçue dans le délai');
    process.exitCode = 1;
  } else {
    console.log(`✓ réponse reçue (busy observé : ${sawBusy}) :`);
    console.log('  « ' + (reply.text || '(vide)').replace(/\n+/g, ' ').slice(0, 300) + ' »');
    console.log(`  outils : ${reply.tools.length ? reply.tools.map((t) => `${t.name}:${t.status}`).join(', ') : 'aucun'}`);
  }
} finally {
  // Nettoyage : suppression de la session de test directement sur le serveur OpenCode.
  try {
    const password = readServicePassword();
    const auth = Buffer.from(`opencode:${password}`).toString('base64');
    const del = await fetch(`${health.url}/api/session/${encodeURIComponent(session.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Basic ${auth}` },
    });
    console.log(`✓ session de test supprimée (${del.status})`);
  } catch (err) {
    console.warn('⚠ suppression de la session de test impossible :', err.message);
  }
}
