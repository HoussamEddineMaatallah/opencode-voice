#!/usr/bin/env node
/**
 * Lance OpenCode Voice comme une application de bureau (Windows) :
 * démarre le serveur, ouvre une fenêtre Edge dédiée, puis s'arrête à sa fermeture.
 */
import fs from 'node:fs';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const PORT = Number(process.env.PORT || 3456);
const URL_APP = `http://127.0.0.1:${PORT}`;

const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
  .filter(Boolean)
  .map((base) => path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .find((file) => fs.existsSync(file));

if (!edge) {
  console.error('Microsoft Edge est introuvable. Utilise `npm start` puis ouvre ' + URL_APP);
  process.exit(1);
}

const alreadyRunning = await fetch(`${URL_APP}/api/health`)
  .then((res) => res.ok)
  .catch(() => false);

if (!alreadyRunning) {
  // Après un redémarrage du PC, le service OpenCode peut être arrêté.
  await promisify(exec)('opencode service start', { timeout: 20000, windowsHide: true }).catch(() => {});
  await import('./server.mjs');
}

// Un profil dédié garde la fenêtre dans son propre processus, ce qui permet de détecter sa fermeture.
const profile = path.join(process.env.LOCALAPPDATA, 'OpenCodeVoice', 'edge-profile');
const win = spawn(
  edge,
  [`--app=${URL_APP}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--window-size=1280,860'],
  { stdio: 'ignore' }
);
win.on('exit', () => process.exit(0));
