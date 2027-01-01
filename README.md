# 🎙️ OpenCode Voice

**Parle à ton agent de code. Il agit, puis il te répond à voix haute.**

OpenCode Voice est une interface web d'appels vocaux pour [OpenCode](https://opencode.ai). Elle se branche sur le serveur OpenCode déjà présent sur ta machine.

![Node](https://img.shields.io/badge/node-%3E%3D20-339933)
![Dépendances](https://img.shields.io/badge/d%C3%A9pendances-0-blue)
![Licence](https://img.shields.io/badge/licence-MIT-lightgrey)

![Interface d'OpenCode Voice](docs/screenshot.png)

## ✨ Fonctionnalités

- 📞 **Mode appel** mains libres : tu parles, l'agent répond, le micro se rouvre
- ⚡ La réponse est lue phrase par phrase, pendant que l'agent écrit
- ✂️ Coupure de parole : commence à parler et la voix se tait (un casque évite les échos)
- 🤏 Réponses courtes, adaptées à la conversation
- 🔑 Ajout de clés API (OpenAI, Google, Groq, OpenRouter…) depuis l'interface ; OpenCode les enregistre
- 💬 Commandes vocales : « stop », « répète », « nouvelle session », « raccroche »
- ✋ Autorisations (« autorise » / « refuse ») et réponses aux questions à la voix
- 🔊 Annonce des actions, signal sonore et micro animé selon ton volume
- 🗣️ Reconnaissance et synthèse vocales (français, anglais, espagnol, arabe, allemand)
- 🛠️ Suivi en direct des actions de l'agent (terminal, fichiers, recherche)
- 🔐 Demandes d'autorisation et questions de l'agent affichées dans l'interface
- 🔁 Choix du modèle, du niveau de réflexion et de la session
- ⌨️ Saisie au clavier en complément de la voix

## 🚀 Démarrage

**Prérequis :** Node.js 20+, OpenCode V2 installé et lancé au moins une fois, Chrome ou Edge.

```bash
git clone https://github.com/HoussamEddineMaatallah/opencode-voice.git
cd opencode-voice
npm start
```

Ouvre ensuite <http://127.0.0.1:3456>, autorise le micro et clique sur **Démarrer l'appel**.

Aucun `npm install` n'est nécessaire.

### 🖥️ Application de bureau (Windows)

```bash
npm run install-desktop
```

Une icône **OpenCode Voice** apparaît sur le Bureau et dans le menu Démarrer. Elle ouvre l'application dans sa propre fenêtre, sans terminal ; fermer la fenêtre arrête le serveur. Elle utilise Microsoft Edge et ne nécessite aucun téléchargement.

Si tu déplaces le dossier, relance la commande.

### Travailler sur un autre projet

L'agent travaille dans le dossier courant. Pour viser un autre dossier :

```powershell
# PowerShell
$env:OPENCODE_VOICE_DIR = "C:\chemin\vers\mon-projet"; npm start
```

```bash
# macOS / Linux
OPENCODE_VOICE_DIR=/chemin/vers/mon-projet npm start
```

## ⚙️ Configuration

| Variable | Rôle | Défaut |
|---|---|---|
| `PORT` | Port de l'interface | `3456` |
| `OPENCODE_VOICE_DIR` | Dossier de travail de l'agent | dossier courant |
| `OPENCODE_URL` | Adresse du serveur OpenCode | détectée automatiquement |
| `OPENCODE_PASSWORD` | Mot de passe du serveur | lu dans la config OpenCode |

## ⌨️ Raccourcis

| Touche | Action |
|---|---|
| `Espace` | Parler, arrêter, ou couper la voix |
| `Échap` | Raccrocher |

## 🧩 Architecture

```
Navigateur  ──►  server.mjs (127.0.0.1)  ──►  serveur OpenCode  ──►  modèle IA
 micro / voix       relais + mot de passe         agent + outils
```

```
server.mjs              serveur local et relais d'API
public/                 interface (HTML, CSS, JavaScript)
scripts/smoke-test.mjs  test de bout en bout
```

## 🔒 Sécurité et confidentialité

- Le serveur écoute **uniquement** sur `127.0.0.1` et refuse les requêtes venant d'autres sites.
- Le mot de passe OpenCode reste côté serveur, jamais envoyé au navigateur.
- N'expose pas ce port sur Internet : il permet de piloter un agent qui exécute des commandes.
- La reconnaissance vocale du navigateur (Chrome, Edge) **envoie l'audio aux serveurs de l'éditeur**. Tes messages sont aussi transmis au fournisseur du modèle choisi.
- « Toujours autoriser » enregistre la permission dans OpenCode : lis la demande avant de cliquer.

## 🧪 Test

Avec le serveur lancé :

```bash
node scripts/smoke-test.mjs
```

Le test envoie un vrai message au modèle par défaut, puis supprime sa session.

## 📄 Licence

[MIT](LICENSE)
