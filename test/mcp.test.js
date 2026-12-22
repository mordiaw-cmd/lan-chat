// Tests du serveur MCP (mcp/lanchat-mcp.mjs) : un vrai serveur LAN Chat, de vrais comptes chiffrés, et le MCP
// piloté en JSON-RPC sur stdin / stdout. Ce que le MCP envoie doit être lisible par le code du navigateur, et inversement.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');

const PORT = 4800 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lanchat-mcp-test-'));
const ROOT = path.join(__dirname, '..');
let server, E2E;
const procs = [];

async function call(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

// Création de compte exactement comme le navigateur (public/js/ui/auth.js)
const people = {};
async function register(name, password) {
  const kdfSalt = E2E.randomB64(16);
  const { authKey, encKey } = await E2E.deriveFromPassword(password, kdfSalt);
  const id = await E2E.createIdentity(encKey);
  const r = await call('POST', '/api/register', { body: { name, code: 'test', authKey, kdfSalt, pub: id.pub, encPriv: id.encPriv } });
  assert.equal(r.status, 201);
  people[name] = { token: r.data.token, priv: id.priv, pub: id.pub };
}

// Le MCP, lancé comme le ferait Claude
function mcp(user, password) {
  const p = spawn(process.execPath, [path.join(ROOT, 'mcp/lanchat-mcp.mjs')], {
    env: { ...process.env, LANCHAT_URL: BASE, LANCHAT_USER: user, LANCHAT_PASSWORD: password, LANCHAT_KEYCHAIN_SERVICE: '' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  procs.push(p);
  const waiting = new Map();
  createInterface({ input: p.stdout }).on('line', l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  let n = 0;
  const rpc = (method, params) => new Promise(resolve => {
    const id = ++n;
    waiting.set(id, resolve);
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = async (name, args = {}) => {
    const r = (await rpc('tools/call', { name, arguments: args })).result;
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
  };
  return { rpc, tool, notify: (method) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n') };
}

// Lecture côté « navigateur » de moussa
async function channelKey(who, ch) {
  const { data } = await call('GET', '/api/keys', { token: people[who].token });
  const e = data.mine[ch];
  return (await E2E.unwrapChannelKey(people[who].priv, e.wrapped, e.fromPub, ch)).key;
}
async function lastMessage(who, ch) {
  const { data } = await call('GET', '/api/messages?channel=' + encodeURIComponent(ch), { token: people[who].token });
  return data.messages.at(-1);
}

before(async () => {
  globalThis.window ??= globalThis;
  ({ E2E } = await import('../public/js/lib/e2e.js'));
  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT), LANCHAT_HTTP: '1', LANCHAT_CODE: 'test', DATABASE_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('le serveur ne démarre pas')), 15000);
    server.stdout.on('data', d => { if (String(d).includes('démarré')) { clearTimeout(t); setTimeout(resolve, 150); } });
    server.on('exit', code => reject(new Error('serveur arrêté : ' + code)));
  });
  await register('awa', 'mot de passe d’awa');
  await register('moussa', 'mot de passe de moussa');
});
after(() => { procs.forEach(p => p.kill()); server?.kill(); fs.rmSync(DATA, { recursive: true, force: true }); });

let awa;
test('MCP : poignée de main et liste des outils', async () => {
  awa = mcp('awa', 'mot de passe d’awa');
  const init = await awa.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'lanchat');
  awa.notify('notifications/initialized');
  const names = (await awa.rpc('tools/list')).result.tools.map(t => t.name);
  for (const n of ['whoami', 'list_channels', 'list_users', 'read_messages', 'read_thread', 'search_messages', 'send_message', 'send_file', 'download_file']) assert.ok(names.includes(n), n);
  assert.equal((await awa.tool('whoami')).me, 'awa');
});

test('MCP : canaux et annuaire', async () => {
  const { channels } = await awa.tool('list_channels');
  assert.ok(channels.some(c => c.name === 'general' && !c.private));
  const { users } = await awa.tool('list_users', { query: 'mous' });
  assert.deepEqual(users.map(u => u.name), ['moussa']);
});

let rootId;
test('MCP : message de canal lisible dans le navigateur (clé de canal créée par le MCP)', async () => {
  const r = await awa.tool('send_message', { channel: '#general', text: 'Bonjour @moussa, le point est à 15 h' });
  assert.equal(r.sent, true);
  rootId = r.id;
  const m = await lastMessage('moussa', 'general');
  assert.equal(m.id, rootId);
  assert.equal(m.text, undefined, 'le serveur ne reçoit que du chiffré');
  assert.deepEqual(m.mentions, ['moussa']);
  const p = await E2E.decryptPayload(await channelKey('moussa', 'general'), m.enc, 'general');
  assert.equal(p.text, 'Bonjour @moussa, le point est à 15 h');
});

test('MCP : message privé lisible dans le navigateur', async () => {
  const r = await awa.tool('send_message', { user: 'moussa', text: 'Message privé' });
  assert.equal(r.conversation, '@moussa');
  const ch = '@awa|moussa';
  const m = await lastMessage('moussa', ch);
  const key = await E2E.dmKey(people.moussa.priv, people.awa.pub, ch);
  assert.equal((await E2E.decryptPayload(key, m.enc, ch)).text, 'Message privé');
});

test('MCP : lit ce que le navigateur écrit (canal, fil, recherche)', async () => {
  const enc = await E2E.encryptPayload(await channelKey('moussa', 'general'), { text: 'Bien reçu, je serai là' }, 'general');
  assert.equal((await call('POST', '/api/messages', { token: people.moussa.token, body: { channel: 'general', enc, parent: rootId } })).status, 201);
  const thread = await awa.tool('read_thread', { thread_id: rootId });
  assert.equal(thread.conversation, '#general');
  assert.equal(thread.replies[0].text, 'Bien reçu, je serai là');
  assert.equal(thread.replies[0].from, 'moussa');
  const { messages } = await awa.tool('read_messages', { channel: 'general' });
  assert.equal(messages.at(-1).text, 'Bonjour @moussa, le point est à 15 h');
  assert.equal(messages.at(-1).replies, 1);
  const reply = await awa.tool('send_message', { channel: 'general', thread_id: rootId, text: 'Parfait' });
  assert.equal(reply.thread_of, rootId);
  const found = await awa.tool('search_messages', { query: 'BIEN REÇU' });
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0].conversation, '#general');
});

test('MCP : fichier envoyé lisible dans le navigateur, fichier du navigateur enregistré par le MCP', async () => {
  // MCP -> navigateur
  const src = path.join(DATA, 'compte-rendu.txt');
  fs.writeFileSync(src, 'Compte rendu : tout est prêt ✅');
  const r = await awa.tool('send_file', { channel: 'general', path: src, text: 'Le CR pour @moussa' });
  assert.equal(r.sent, true);
  assert.equal(r.file, 'compte-rendu.txt');
  const m = await lastMessage('moussa', 'general');
  assert.deepEqual(m.mentions, ['moussa']);
  const key = await channelKey('moussa', 'general');
  const p = await E2E.decryptPayload(key, m.enc, 'general');
  assert.equal(p.text, 'Le CR pour @moussa');
  assert.equal(p.file.name, 'compte-rendu.txt');
  assert.equal(p.file.type, 'text/plain');
  const raw = await (await fetch(`${BASE}/files/${m.file.id}`, { headers: { Authorization: 'Bearer ' + people.moussa.token } })).arrayBuffer();
  assert.notEqual(Buffer.from(raw).toString(), 'Compte rendu : tout est prêt ✅', 'le serveur ne stocke que du chiffré');
  assert.equal(Buffer.from(await E2E.decryptFile(key, p.file.iv, raw, 'general')).toString(), 'Compte rendu : tout est prêt ✅');
  const { messages } = await awa.tool('read_messages', { channel: 'general', limit: 1 });
  assert.equal(messages[0].text, 'Le CR pour @moussa [fichier : compte-rendu.txt]');

  // navigateur -> MCP (comme composer.js : fichier chiffré, envoyé, puis annoncé par un message chiffré)
  const ch = '@awa|moussa';
  const dm = await E2E.dmKey(people.moussa.priv, people.awa.pub, ch);
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  const encrypted = await E2E.encryptFile(dm, bytes, ch);
  const up = await fetch(BASE + '/api/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + people.moussa.token, 'Content-Type': 'application/octet-stream' }, body: encrypted.data });
  const { fileId } = await up.json();
  const enc = await E2E.encryptPayload(dm, { text: '', file: { name: 'photo.png', type: 'image/png', size: bytes.length, iv: encrypted.iv } }, ch);
  const sent = await call('POST', '/api/messages', { token: people.moussa.token, body: { channel: ch, enc, fileId } });
  const dir = path.join(DATA, 'recus');
  const d1 = await awa.tool('download_file', { message_id: sent.data.id, directory: dir });
  assert.equal(d1.saved, path.join(dir, 'photo.png'));
  assert.equal(d1.from, 'moussa');
  assert.deepEqual([...fs.readFileSync(d1.saved)], [...bytes]);
  const d2 = await awa.tool('download_file', { message_id: sent.data.id, directory: dir });
  assert.equal(d2.saved, path.join(dir, 'photo (1).png'), 'jamais d’écrasement');

  assert.match((await awa.tool('send_file', { channel: 'general', path: path.join(DATA, 'absent.pdf') })).error, /introuvable/);
  assert.match((await awa.tool('download_file', { message_id: rootId })).error, /pas de fichier/);
});

test('MCP : erreurs claires (canal inconnu, mauvais mot de passe)', async () => {
  assert.match((await awa.tool('send_message', { channel: 'nexistepas', text: 'x' })).error, /Canal inconnu/);
  assert.match((await awa.tool('send_message', { user: 'personne', text: 'x' })).error, /Personne inconnue/);
  const bad = mcp('awa', 'faux');
  assert.match((await bad.tool('whoami')).error, /incorrect/);
});
