#!/usr/bin/env node
// Serveur MCP (Model Context Protocol) de LAN Chat : permet à un assistant (Claude…) de lire et d'envoyer
// des messages en ton nom, comme le ferait l'application.
//
// Le chiffrement de bout en bout est respecté : ce programme tourne sur ton poste, se connecte avec ton
// pseudo et ton mot de passe, ouvre ta clé privée localement et chiffre / déchiffre exactement comme le
// navigateur (il réutilise public/js/lib/e2e.js). Le serveur ne voit toujours que du chiffré.
//
// Configuration (variables d'environnement) :
//   LANCHAT_URL                 adresse du chat, ex. https://chat.digita.sn
//   LANCHAT_USER                ton pseudo
//   LANCHAT_KEYCHAIN_SERVICE    (macOS) nom de l'entrée du trousseau qui contient le mot de passe, compte = LANCHAT_USER
//   LANCHAT_PASSWORD            sinon, le mot de passe en clair (déconseillé)
//   LANCHAT_INSECURE=1          accepter un certificat auto-signé (mode bureau)
//
// Aucune dépendance : Node.js 20 ou plus récent.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, stat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import nodePath from 'node:path';
import { createInterface } from 'node:readline';

globalThis.window ??= globalThis; // e2e.js est écrit pour le navigateur (window.crypto, btoa, atob)
process.removeAllListeners('warning'); // « module sans type » à l'import de e2e.js : sans effet, bruit inutile
const { E2E } = await import('../public/js/lib/e2e.js');

const VERSION = '1.0.0';
const BASE = String(process.env.LANCHAT_URL || '').replace(/\/+$/, '');
const USER = String(process.env.LANCHAT_USER || '');
if (process.env.LANCHAT_INSECURE === '1') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// ---------- Session ----------
let session = null; // { token, me, priv }
const chKeys = new Map(); // canal -> { raw, key }
let holders = {};

function password() {
  if (process.env.LANCHAT_PASSWORD) return process.env.LANCHAT_PASSWORD;
  const service = process.env.LANCHAT_KEYCHAIN_SERVICE;
  if (!service) throw new Error('Mot de passe introuvable : définir LANCHAT_KEYCHAIN_SERVICE (trousseau macOS) ou LANCHAT_PASSWORD.');
  try {
    return execFileSync('security', ['find-generic-password', '-s', service, '-a', USER, '-w'], { encoding: 'utf8' }).replace(/\n$/, '');
  } catch {
    throw new Error(`Entrée « ${service} » / « ${USER} » absente du trousseau.`);
  }
}

async function http(method, path, { body, token = session?.token, retry = true } = {}) {
  if (!BASE) throw new Error('LANCHAT_URL n’est pas définie.');
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && token && retry) { session = null; await login(); return http(method, path, { body, retry: false }); }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `${method} ${path} : HTTP ${res.status}`);
  return data;
}

async function login() {
  if (session) return session;
  if (!USER) throw new Error('LANCHAT_USER n’est pas défini.');
  const pre = await http('GET', '/api/prelogin?name=' + encodeURIComponent(USER), { token: null });
  if (!pre.exists) throw new Error(`Le compte « ${USER} » n’existe pas sur ${BASE}.`);
  const { authKey, encKey } = await E2E.deriveFromPassword(password(), pre.kdfSalt);
  const r = await http('POST', '/api/login', { body: { name: USER, authKey }, token: null });
  const priv = await E2E.openIdentity(encKey, r.encPriv);
  session = { token: r.token, me: r.name, priv };
  chKeys.clear();
  return session;
}

// État complet vu par le compte (canaux, personnes, clés) : premier événement du flux temps réel.
async function state() {
  await login();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(`${BASE}/api/events?device=mcp`, { headers: { Authorization: 'Bearer ' + session.token }, signal: ctrl.signal });
    if (!res.ok) throw new Error('Flux temps réel : HTTP ' + res.status);
    const reader = res.body.getReader();
    const td = new TextDecoder();
    let buf = '';
    for (;;) {
      const m = buf.match(/event: hello\ndata: (.*)\n\n/);
      if (m) return JSON.parse(m[1]);
      const { value, done } = await reader.read();
      if (done) throw new Error('Flux temps réel interrompu');
      buf += td.decode(value, { stream: true });
    }
  } finally { clearTimeout(timer); ctrl.abort(); }
}

let cache = null; // { at, users: Map, channels: Map, dms }
async function directory(fresh = false) {
  if (!fresh && cache && Date.now() - cache.at < 60000) return cache;
  const s = await state();
  cache = {
    at: Date.now(),
    users: new Map(s.users.map(u => [u.name, u])),
    channels: new Map(s.channels.map(c => [c.name, c])),
    dms: s.dms,
  };
  await applyKeys(s.keys);
  return cache;
}

// ---------- Clés ----------
async function applyKeys({ mine, holders: h }) {
  holders = h;
  for (const [ch, entry] of Object.entries(mine)) {
    if (chKeys.has(ch)) continue;
    try { chKeys.set(ch, await E2E.unwrapChannelKey(session.priv, entry.wrapped, entry.fromPub, ch)); } catch {}
  }
}
const isDm = ch => ch.startsWith('@');
const dmId = (a, b) => '@' + [a, b].sort().join('|');
const dmOther = ch => ch.slice(1).split('|').find(n => n !== session.me) || session.me;

async function keyFor(ch) {
  const dir = await directory();
  if (isDm(ch)) {
    const pub = dir.users.get(dmOther(ch))?.pub;
    return pub ? E2E.dmKey(session.priv, pub, ch) : null;
  }
  if (chKeys.has(ch)) return chKeys.get(ch).key;
  await applyKeys(await http('GET', '/api/keys'));
  if (chKeys.has(ch)) return chKeys.get(ch).key;
  // Personne n'a encore ouvert ce canal : on crée sa clé, comme le ferait le navigateur.
  const c = dir.channels.get(ch);
  if (c && !(holders[ch] || []).length) {
    const ck = await E2E.newChannelKey();
    const audience = [...dir.users.values()].filter(u => !u.deactivated && (!c.private || c.members.includes(u.name)));
    if (!audience.some(u => u.name === session.me)) audience.push(dir.users.get(session.me));
    const keys = {};
    for (const u of audience) keys[u.name] = await E2E.wrapChannelKey(session.priv, ck.raw, u.pub, ch);
    try {
      holders[ch] = (await http('POST', '/api/keys', { body: { channel: ch, keys } })).holders;
      chKeys.set(ch, ck);
      return ck.key;
    } catch { await applyKeys(await http('GET', '/api/keys')); }
  }
  // La clé existe mais ne nous a pas encore été transmise : elle arrive quand un membre est connecté.
  for (let i = 0; i < 6 && !chKeys.has(ch); i++) {
    await new Promise(r => setTimeout(r, 1000));
    await applyKeys(await http('GET', '/api/keys'));
  }
  return chKeys.get(ch)?.key || null;
}

// ---------- Conversations ----------
// « general », « #general », « @awa » ou l'identifiant brut « @awa|moussa »
async function resolve({ channel, user }) {
  const dir = await directory();
  let target = String(user || channel || '').trim();
  if (!target) throw new Error('Indiquer `channel` ou `user`.');
  if (user || (target.startsWith('@') && !target.includes('|'))) {
    const name = target.replace(/^@/, '');
    const u = dir.users.get(name) || [...dir.users.values()].find(x => x.displayName.toLowerCase() === name.toLowerCase());
    if (!u) throw new Error(`Personne inconnue : ${name}. Voir list_users.`);
    return dmId(session.me, u.name);
  }
  if (target.startsWith('@')) return target;
  target = target.replace(/^#/, '');
  if (!dir.channels.has(target)) {
    const again = await directory(true);
    if (!again.channels.has(target)) throw new Error(`Canal inconnu ou non visible : #${target}. Voir list_channels.`);
  }
  return target;
}
const label = ch => isDm(ch) ? '@' + dmOther(ch) : '#' + ch;

async function decrypt(m) {
  let p = {};
  if (!m.enc) p = { text: m.text || '' };
  else {
    try {
      const key = await keyFor(m.channel);
      p = key ? await E2E.decryptPayload(key, m.enc, m.channel) : { locked: true };
    } catch { p = { locked: true }; }
  }
  const extra = [];
  if (p.locked) extra.push('[message illisible : clé indisponible]');
  if (p.file) extra.push(`[fichier : ${p.file.name || 'sans nom'}]`);
  if (p.poll) extra.push(`[sondage : ${p.poll.question || ''}]`);
  if (p.call) extra.push('[appel]');
  if (p.shared) extra.push('[message partagé]');
  return {
    id: m.id,
    date: new Date(m.ts).toISOString(),
    from: m.user,
    text: [p.text || '', ...extra].filter(Boolean).join(' '),
    ...(m.parent ? { thread_of: m.parent } : {}),
    ...(m.thread ? { replies: m.thread.count } : {}),
    ...(m.edited ? { edited: true } : {}),
  };
}

function mentionsIn(text, dir) {
  const out = new Set();
  const plain = String(text || '').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
  for (const [, n] of plain.matchAll(/(?:^|[\s(])@([\w.\-À-ÿ]+)/g)) {
    if (['tous', 'here', 'channel'].includes(n.toLowerCase())) out.add('here');
    else if (dir.users.has(n)) out.add(n);
  }
  return [...out];
}

// ---------- Fichiers ----------
const MAX_UPLOAD = 500 * 1024 * 1024;
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.zip': 'application/zip', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const expand = p => nodePath.resolve(String(p || '').replace(/^~(?=$|\/)/, homedir()));

async function uploadEncrypted(blob, retry = true) {
  await login();
  const res = await fetch(BASE + '/api/upload', {
    method: 'POST', headers: { Authorization: 'Bearer ' + session.token, 'Content-Type': 'application/octet-stream' }, body: blob,
  });
  if (res.status === 401 && retry) { session = null; return uploadEncrypted(blob, false); }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'Échec de l’envoi du fichier : HTTP ' + res.status);
  return data.fileId;
}

// Nom libre dans le dossier : « rapport.pdf », puis « rapport (1).pdf »…
async function freeName(dir, name) {
  const { name: base, ext } = nodePath.parse(name);
  for (let i = 0; ; i++) {
    const p = nodePath.join(dir, i ? `${base} (${i})${ext}` : name);
    try { await stat(p); } catch { return p; }
  }
}

// ---------- Outils ----------
const target = {
  channel: { type: 'string', description: 'Canal, ex. « general » ou « #general »' },
  user: { type: 'string', description: 'Pseudo de la personne pour une conversation privée, ex. « awa »' },
};
const tools = {
  whoami: {
    description: 'Compte LAN Chat utilisé et adresse du chat.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => { const s = await login(); return { me: s.me, url: BASE }; },
  },
  list_channels: {
    description: 'Canaux visibles (publics et privés dont tu es membre) et conversations privées existantes.',
    inputSchema: { type: 'object', properties: { include_archived: { type: 'boolean' } } },
    run: async ({ include_archived }) => {
      const dir = await directory(true);
      return {
        channels: [...dir.channels.values()].filter(c => include_archived || !c.archived).map(c => ({
          name: c.name, private: !!c.private, topic: c.topic || '', member: c.members.includes(session.me),
          members: c.members.length, ...(c.archived ? { archived: true } : {}),
        })),
        direct_messages: dir.dms.map(label),
      };
    },
  },
  list_users: {
    description: 'Annuaire : pseudo, nom affiché, fonction.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Filtre sur le pseudo, le nom ou la fonction' } } },
    run: async ({ query }) => {
      const dir = await directory(true);
      const q = String(query || '').toLowerCase();
      return {
        users: [...dir.users.values()].filter(u => !u.deactivated)
          .filter(u => !q || [u.name, u.displayName, u.title].some(x => String(x || '').toLowerCase().includes(q)))
          .map(u => ({ name: u.name, display_name: u.displayName, title: u.title, ...(u.status ? { status: u.status.text } : {}) })),
      };
    },
  },
  read_messages: {
    description: 'Derniers messages d’un canal ou d’une conversation privée (déchiffrés localement), du plus ancien au plus récent.',
    inputSchema: {
      type: 'object',
      properties: { ...target, limit: { type: 'number', description: 'Nombre de messages (défaut 30, max 100)' }, before: { type: 'number', description: 'Messages antérieurs à cet id' } },
    },
    run: async args => {
      const ch = await resolve(args);
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 30));
      const q = new URLSearchParams({ channel: ch, ...(args.before ? { before: String(args.before) } : {}) });
      const r = await http('GET', '/api/messages?' + q);
      const list = r.messages.slice(-limit);
      return { conversation: label(ch), messages: await Promise.all(list.map(decrypt)), has_more: r.hasMore || r.messages.length > limit };
    },
  },
  read_thread: {
    description: 'Un fil de discussion : le message d’origine et ses réponses.',
    inputSchema: { type: 'object', properties: { thread_id: { type: 'number', description: 'id du message d’origine' } }, required: ['thread_id'] },
    run: async ({ thread_id }) => {
      await directory();
      const r = await http('GET', '/api/thread/' + Number(thread_id));
      return { conversation: label(r.parent.channel), parent: await decrypt(r.parent), replies: await Promise.all(r.replies.map(decrypt)) };
    },
  },
  search_messages: {
    description: 'Recherche plein texte dans les messages récents visibles (déchiffrés localement).',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, ...target, limit: { type: 'number', description: 'Défaut 20' } },
      required: ['query'],
    },
    run: async args => {
      await directory();
      const ch = args.channel || args.user ? await resolve(args) : null;
      const q = String(args.query).toLowerCase();
      const r = await http('GET', '/api/all');
      const hits = [];
      for (const m of r.messages.reverse()) {
        if (ch && m.channel !== ch) continue;
        const d = await decrypt(m);
        if (d.text.toLowerCase().includes(q)) hits.push({ conversation: label(m.channel), ...d });
        if (hits.length >= (Number(args.limit) || 20)) break;
      }
      return { results: hits };
    },
  },
  send_message: {
    description: 'Envoie un message en ton nom (chiffré de bout en bout) dans un canal, une conversation privée ou un fil. Markdown et @mentions acceptés.',
    inputSchema: {
      type: 'object',
      properties: {
        ...target,
        text: { type: 'string' },
        thread_id: { type: 'number', description: 'Répondre dans le fil de ce message' },
        also_to_channel: { type: 'boolean', description: 'Réponse de fil aussi publiée dans le canal' },
      },
      required: ['text'],
    },
    run: async args => {
      const ch = await resolve(args);
      const text = String(args.text || '');
      if (!text.trim()) throw new Error('Message vide.');
      const key = await keyFor(ch);
      if (!key) throw new Error(isDm(ch) ? 'Impossible d’écrire à cette personne.' : 'La clé de chiffrement de ce canal ne t’a pas encore été transmise : ouvre-le une fois dans l’application pendant qu’un membre est connecté, puis réessaie.');
      const enc = await E2E.encryptPayload(key, { text }, ch);
      const body = { channel: ch, enc, mentions: mentionsIn(text, await directory()) };
      if (args.thread_id) { body.parent = Number(args.thread_id); if (args.also_to_channel) body.broadcast = true; }
      const m = await http('POST', '/api/messages', { body });
      return { sent: true, id: m.id, conversation: label(ch), ...(m.parent ? { thread_of: m.parent } : {}) };
    },
  },
  send_file: {
    description: 'Envoie un fichier de ton poste en ton nom (chiffré de bout en bout, 500 Mo max) dans un canal, une conversation privée ou un fil, avec un texte facultatif.',
    inputSchema: {
      type: 'object',
      properties: {
        ...target,
        path: { type: 'string', description: 'Chemin du fichier sur ce poste (absolu ou ~/…)' },
        name: { type: 'string', description: 'Nom affiché (défaut : nom du fichier)' },
        text: { type: 'string', description: 'Texte accompagnant le fichier' },
        thread_id: { type: 'number', description: 'Envoyer dans le fil de ce message' },
      },
      required: ['path'],
    },
    run: async args => {
      const file = expand(args.path);
      const info = await stat(file).catch(() => null);
      if (!info || !info.isFile()) throw new Error('Fichier introuvable : ' + file);
      if (info.size > MAX_UPLOAD) throw new Error('Fichier trop gros (500 Mo max).');
      const ch = await resolve(args);
      const key = await keyFor(ch);
      if (!key) throw new Error(isDm(ch) ? 'Impossible d’écrire à cette personne.' : 'La clé de chiffrement de ce canal ne t’a pas encore été transmise : ouvre-le une fois dans l’application pendant qu’un membre est connecté, puis réessaie.');
      const name = nodePath.basename(String(args.name || '').trim() || file);
      const type = MIME[nodePath.extname(name).toLowerCase()] || 'application/octet-stream';
      const encrypted = await E2E.encryptFile(key, await readFile(file), ch);
      const fileId = await uploadEncrypted(encrypted.data);
      const text = String(args.text || '');
      const enc = await E2E.encryptPayload(key, { text, file: { name, type, size: info.size, iv: encrypted.iv } }, ch);
      const body = { channel: ch, enc, fileId, mentions: mentionsIn(text, await directory()) };
      if (args.thread_id) body.parent = Number(args.thread_id);
      const m = await http('POST', '/api/messages', { body });
      return { sent: true, id: m.id, conversation: label(ch), file: name, size: info.size };
    },
  },
  download_file: {
    description: 'Enregistre sur ce poste (déchiffré) le fichier joint à un message. L’id du message est donné par read_messages, read_thread ou search_messages.',
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'number' },
        directory: { type: 'string', description: 'Dossier de destination (défaut ~/Downloads)' },
      },
      required: ['message_id'],
    },
    run: async ({ message_id, directory: dir }) => {
      await directory();
      const m = (await http('GET', '/api/all')).messages.find(x => x.id === Number(message_id));
      if (!m) throw new Error('Message introuvable (ou trop ancien) : ' + message_id);
      if (!m.file) throw new Error('Ce message n’a pas de fichier joint.');
      let meta = {};
      if (m.enc) {
        const key = await keyFor(m.channel);
        if (!key) throw new Error('Clé de chiffrement indisponible pour cette conversation.');
        meta = (await E2E.decryptPayload(key, m.enc, m.channel)).file || {};
      }
      const res = await fetch(`${BASE}/files/${m.file.id}`, { headers: { Authorization: 'Bearer ' + session.token } });
      if (!res.ok) throw new Error('Fichier introuvable sur le serveur.');
      let bytes = new Uint8Array(await res.arrayBuffer());
      if (m.enc && meta.iv) bytes = await E2E.decryptFile(await keyFor(m.channel), meta.iv, bytes, m.channel);
      const dest = expand(dir || '~/Downloads');
      await mkdir(dest, { recursive: true });
      const out = await freeName(dest, nodePath.basename(meta.name || m.file.name || `fichier-${m.id}`));
      await writeFile(out, bytes);
      return { saved: out, size: bytes.length, from: m.user, conversation: label(m.channel) };
    },
  },
};

// ---------- Protocole MCP (JSON-RPC 2.0 sur stdin / stdout, un message par ligne) ----------
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
async function handle(req) {
  const { id, method, params = {} } = req;
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'lanchat', version: VERSION },
        instructions: 'LAN Chat : chat d’équipe chiffré de bout en bout. Les messages partent au nom de la personne connectée : faire valider le texte et le destinataire avant send_message.',
      };
    case 'ping': return {};
    case 'tools/list':
      return { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) };
    case 'tools/call': {
      const t = tools[params.name];
      if (!t) throw Object.assign(new Error('Outil inconnu : ' + params.name), { code: -32602 });
      try {
        const out = await t.run(params.arguments || {});
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
    default:
      if (id === undefined) return undefined; // notification
      throw Object.assign(new Error('Méthode inconnue : ' + method), { code: -32601 });
  }
}

createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'JSON invalide' } }); }
  try {
    const result = await handle(req);
    if (req.id !== undefined) send({ id: req.id, result });
  } catch (e) {
    if (req.id !== undefined) send({ id: req.id, error: { code: e.code || -32603, message: e.message } });
  }
});
