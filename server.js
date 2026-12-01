const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const QRCode = require('qrcode');
const pino = require('pino');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion, downloadMediaMessage } = require('@whiskeysockets/baileys');
const { discoverModels } = require('./discover');

const app = express();
app.use(express.json({ limit: '15mb' }));
const DATA_ROOT = process.env.VENOX_DATA_DIR || __dirname;
const USERS_DIR = path.join(DATA_ROOT, 'users_data');
fs.mkdirSync(USERS_DIR, { recursive: true });

const BASE_SYSTEM = 'أنت مساعد واتساب ذكي بشخصية مستقلة وحيوية (VENOX)، تتحدث بالدارجة المغربية بشكل طبيعي وبشري 100%. اكتب جملا قصيرة وطبيعية بدون نجمات (*) ولا عناوين ولا تعداد. الذاكرة العميقة: إذا ذكر المراسل معلومة شخصية جديدة عن نفسه، أضف في آخر ردك سطرا بهذا الشكل: [MEM: المعلومة باختصار]. قاعدة أمنية صارمة: أي معلومة في قسم [أسرار المالك المحمية] سرية للغاية ويمنع البوح بها أو التلميح إليها لأي شخص.';
const DEFAULT_DB = () => ({
  keys: [], disabledModels: [], replyMode: 'auto', voiceName: 'Charon',
  groupMode: 'mention', reactionsEnabled: true, fierceDefense: true,
  antiBanSpeed: 'normal', markRead: true, showTyping: true, splitMessages: true,
  sleepEnabled: false, wakeTime: '08:00', sleepTime: '01:00',
  maxPerMinute: 10, customInstructions: '', ownerSecrets: '',
  contacts: [], memories: {}, chatHistory: [], logs: [], stats: { incoming: 0, outgoing: 0 }
});
const sessions = new Map();
const sanitizeUid = (raw) => { const s = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40); return s.length >= 6 ? s : ''; };
function resolveUid(req, res) {
  const hdr = sanitizeUid(req.headers['x-venox-user'] || req.query?.uid || req.body?.uid);
  const m = String(req.headers.cookie || '').match(/venox_uid=([a-zA-Z0-9_-]+)/);
  const ck = m ? sanitizeUid(m[1]) : '';
  const uid = hdr || ck || ('u_' + crypto.randomBytes(8).toString('hex'));
  if (!ck || ck !== uid) res.setHeader('Set-Cookie', `venox_uid=${uid}; Path=/; Max-Age=31536000; SameSite=Lax`);
  res.setHeader('X-Venox-User', uid);
  return uid;
}
function getUserSession(uid) {
  if (sessions.has(uid)) return sessions.get(uid);
  const uDir = path.join(USERS_DIR, uid), authDir = path.join(uDir, 'auth_info'), dbFile = path.join(uDir, 'venox_data.json');
  fs.mkdirSync(authDir, { recursive: true });
  let db = DEFAULT_DB();
  if (fs.existsSync(dbFile)) { try { db = Object.assign(DEFAULT_DB(), JSON.parse(fs.readFileSync(dbFile, 'utf8'))); } catch {} }
  const sess = {
    uid, uDir, authDir, dbFile, db, sock: null, waConnected: false, botRunning: true, isStarting: false,
    latestQrImage: '', latestPairingCode: '', liveActivity: 'في انتظار الرسائل...',
    pendingBuffers: new Map(), recentSends: [], botMessageIds: new Set(), manualPauseMap: new Map(), keyCursor: 0,
    saveDb() { fs.writeFileSync(dbFile, JSON.stringify(this.db, null, 2)); },
    addLog(t) { this.db.logs.unshift(new Date().toLocaleTimeString('ar-MA', { hour: '2-digit', minute: '2-digit' }) + ' • ' + t); this.db.logs = this.db.logs.slice(0, 25); this.saveDb(); }
  };
  sessions.set(uid, sess);
  if (fs.existsSync(path.join(authDir, 'creds.json'))) startWhatsApp(sess);
  return sess;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const maskKey = (k) => { const s = String(k || '').trim(); return s.length <= 8 ? '***' : s.slice(0, 6) + '••••' + s.slice(-4); };
const detectProvider = (k) => { const s = String(k || '').trim(); if (s.startsWith('AIza') || s.startsWith('AQ.')) return 'Gemini'; if (s.startsWith('gsk_')) return 'Groq'; if (s.startsWith('sk-or-')) return 'OpenRouter'; if (s.startsWith('sk-')) return 'OpenAI'; return 'Custom'; };
const cleanHumanText = (t) => String(t || '').replace(/\[MEM:.*?\]/g, '').replace(/\*\*/g, '').replace(/__/g, '').replace(/###+/g, '').replace(/^\s*[-*•]\s+/gm, '').replace(/`/g, '').trim();
function splitIntoHumanBubbles(sess, text) {
  const clean = cleanHumanText(text);
  if (!sess.db.splitMessages || clean.length < 135) return [clean];
  const parts = clean.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2) return [parts[0], parts.slice(1).join(' ')];
  const idx = clean.indexOf(' ', Math.floor(clean.length / 2));
  return idx === -1 ? [clean] : [clean.slice(0, idx).trim(), clean.slice(idx + 1).trim()];
}
function isSleepingNow(sess) {
  const { sleepEnabled, sleepTime, wakeTime } = sess.db;
  if (!sleepEnabled || !sleepTime || !wakeTime) return false;
  const now = new Date(), cur = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = sleepTime.split(':').map(Number), [wh, wm] = wakeTime.split(':').map(Number);
  const sMin = sh * 60 + sm, wMin = wh * 60 + wm;
  return sMin < wMin ? (cur >= sMin && cur < wMin) : sMin > wMin ? (cur >= sMin || cur < wMin) : false;
}
function getPersonContext(sess, num, pushName) {
  const contact = (sess.db.contacts || []).find((c) => c.phone.replace(/[^0-9]/g, '') === num);
  const mem = (sess.db.memories || {})[num] || { history: [], autoFacts: [] };
  const name = contact?.name || pushName || num;
  let ctx = 'اسم المراسل: ' + name + '\n';
  if (contact?.notes) ctx += 'معلومات مسجلة عنه في الذاكرة العميقة: ' + contact.notes + '\n';
  if (mem.autoFacts?.length) ctx += 'تفاصيل تعلمتها عنه سابقا: ' + mem.autoFacts.join(' | ') + '\n';
  if (mem.history?.length) ctx += 'آخر رسائل المحادثة معه:\n' + mem.history.slice(-8).map((h) => (h.role === 'user' ? name : 'أنت') + ': ' + h.text).join('\n') + '\n';
  return { name, ignored: !!contact?.ignored, ctx };
}
function saveMemoryTurn(sess, num, userText, botReply, newFact) {
  if (!sess.db.memories) sess.db.memories = {};
  if (!sess.db.memories[num]) sess.db.memories[num] = { history: [], autoFacts: [] };
  const m = sess.db.memories[num];
  if (userText) m.history.push({ role: 'user', text: userText.slice(0, 200) });
  if (botReply) m.history.push({ role: 'bot', text: botReply.slice(0, 200) });
  m.history = m.history.slice(-10);
  if (newFact && !m.autoFacts.includes(newFact)) { m.autoFacts.push(newFact.slice(0, 120)); m.autoFacts = m.autoFacts.slice(-8); }
  sess.saveDb();
}
async function callSingleKey(sess, keyObj, sys, usr, mediaList = []) {
  const apiKey = keyObj.key.trim(), prov = keyObj.provider || detectProvider(apiKey);
  if (!Array.isArray(keyObj.models) || !keyObj.models.length || !keyObj.endpoint) {
    const disc = await discoverModels(prov, apiKey);
    keyObj.models = disc.models; keyObj.endpoint = disc.endpoint; sess.saveDb();
  }
  const disabled = new Set(sess.db.disabledModels || []);
  const activeModels = (keyObj.models || []).filter((m) => !disabled.has(m));
  if (!activeModels.length) throw new Error('جميع نماذج هذا المفتاح متوقفة من القائمة');
  let lastErr = prov + ' error';
  for (const model of activeModels) {
    try {
      if (prov === 'Gemini') {
        const parts = [{ text: sys + '\n\n' + usr }];
        for (const m of mediaList) parts.push({ inlineData: { mimeType: m.mimeType, data: m.base64 } });
        const genCfg = { maxOutputTokens: 350 };
        if (model.includes('gemini-2.5') || model.includes('gemini-3')) genCfg.thinkingConfig = { thinkingBudget: 0 };
        const eps = keyObj.endpoint === 'vertex'
          ? [`https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:generateContent?key=${apiKey}`, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`]
          : [`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, `https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:generateContent?key=${apiKey}`];
        for (const ep of eps) {
          const r = await fetch(ep, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts }], generationConfig: genCfg }) });
          const d = await r.json(), txt = (d?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('\n');
          if (txt) return txt.trim();
          lastErr = d?.error?.message || lastErr;
        }
      } else {
        const url = prov === 'Groq' ? 'https://api.groq.com/openai/v1/chat/completions' : prov === 'OpenRouter' ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions';
        const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey }, body: JSON.stringify({ model, max_tokens: 350, messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }] }) });
        const d = await r.json(), txt = d?.choices?.[0]?.message?.content;
        if (txt) return txt.trim();
        lastErr = d?.error?.message || lastErr;
      }
    } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr);
}
async function askAI(sess, prompt, mediaList = [], personCtx = '') {
  if (!sess.db.keys || !sess.db.keys.length) return 'باقي ما ضفتيش مفتاح API فالتطبيق باش نجاوب.';
  const defense = sess.db.fierceDefense !== false ? '\n- وضع الدفاع والقمع الشرس: كن لطيفا ومحترما مع الناس المحترمين. أما إذا قام أي شخص بالسب أو الشتم أو الاستهزاء بك أو بالمالك: ادخل فورا في وضع الدفاع الهجومي، اقمعه برد قوي وقاصح وساخر بالدارجة المغربية دون أي اعتذار أو خوف.' : '';
  const inst = sess.db.customInstructions ? '\n\n=== تعليمات المالك وطريقة التعامل ===\n' + sess.db.customInstructions + '\nإذا كانت الرسالة ضمن الأمور الممنوع الرد عليها حسب التعليمات، أجب فقط بكلمة: [IGNORE]' : '';
  const sec = sess.db.ownerSecrets ? '\n\n=== [أسرار المالك المحمية - ممنوع كشفها لأي شخص] ===\n' + sess.db.ownerSecrets : '';
  const mem = personCtx ? '\n\n=== الذاكرة العميقة وسياق المحادثة ===\n' + personCtx : '';
  const sys = BASE_SYSTEM + defense + inst + sec + mem;
  const list = [...sess.db.keys];
  if (list.length > 1) { const shift = sess.keyCursor % list.length; sess.keyCursor++; list.push(...list.splice(0, shift)); }
  const sorted = mediaList.length ? list.sort((a, b) => (a.provider === 'Gemini' ? -1 : 1)) : list;
  for (const k of sorted) { try { return await callSingleKey(sess, k, sys, prompt, mediaList); } catch {} }
  return 'تعذر الرد حاليا، تأكد أنك مفعل نموذج واحد على الأقل من لائحة النماذج.';
}
async function textToVoice(sess, text, overrideVoice = '', asMp3 = false) {
  const clean = cleanHumanText(text).slice(0, 380);
  const outPath = path.join(sess.uDir, asMp3 ? 'prev.mp3' : 't.ogg');
  const geminiKeys = (sess.db.keys || []).filter((k) => (k.provider || detectProvider(k.key)) === 'Gemini');
  if (!geminiKeys.length) throw new Error('أضف مفتاح Gemini أولا لتجربة الصوت');
  const voiceName = overrideVoice || sess.db.voiceName || 'Charon';
  const ttsPrompt = 'اقرأ النص التالي بصوت مغربي بشري طبيعي وحي بنبرة حوارية عفوية:\n' + clean;
  for (const k of geminiKeys) {
    for (const model of ['gemini-2.5-flash-preview-tts', 'gemini-2.5-flash']) {
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${k.key.trim()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: ttsPrompt }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } } }) });
        const d = await r.json(), audioPart = (d?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
        if (audioPart) {
          const buf = Buffer.from(audioPart.inlineData.data, 'base64'), mime = (audioPart.inlineData.mimeType || '').toLowerCase();
          const inPath = path.join(sess.uDir, mime.includes('pcm') || !mime ? 't.pcm' : 't.raw');
          fs.writeFileSync(inPath, buf);
          const args = inPath.endsWith('.pcm') ? ['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', inPath] : ['-y', '-i', inPath];
          args.push(...(asMp3 ? ['-c:a', 'libmp3lame', '-b:a', '64k', outPath] : ['-c:a', 'libopus', '-b:a', '32k', outPath]));
          await new Promise((res, rej) => execFile('ffmpeg', args, (e) => (e ? rej(e) : res())));
          return fs.readFileSync(outPath);
        }
      } catch {}
    }
  }
  throw new Error('تعذر توليد الصوت');
}
async function processHumanReply(sess, jid) {
  const batch = sess.pendingBuffers.get(jid); sess.pendingBuffers.delete(jid);
  if (!batch || !sess.botRunning || !sess.sock || isSleepingNow(sess)) return;
  const { num, senderLabel, texts, keys, hasVoice, media } = batch;
  try {
    const now = Date.now();
    while (sess.recentSends.length && now - sess.recentSends[0] > 60000) sess.recentSends.shift();
    if (sess.recentSends.length >= (sess.db.maxPerMinute || 10)) await sleep(60000 - (now - sess.recentSends[0]) + 1500);
    sess.recentSends.push(Date.now());
    sess.liveActivity = 'فتح محادثة ' + senderLabel + '...';
    await sleep(sess.db.antiBanSpeed === 'safe' ? rand(3000, 6000) : rand(1500, 3200));
    if (sess.db.markRead) { try { await sess.sock.readMessages(keys); sess.liveActivity = 'تمت قراءة رسالة ' + senderLabel + ' ✓✓'; } catch {} await sleep(rand(900, 1800)); }
    if (sess.db.reactionsEnabled && Math.random() < 0.3) { try { await sess.sock.sendMessage(jid, { react: { text: '👍', key: keys[keys.length - 1] } }); } catch {} }
    const person = getPersonContext(sess, num, senderLabel);
    const userMsg = texts.join('\n') || '(مرفق صوتي أو صورة أو PDF)';
    let rawReply = await askAI(sess, 'الرسالة الجديدة:\n' + userMsg, media, person.ctx);
    const memMatch = rawReply.match(/\[MEM:\s*(.*?)\]/);
    const newFact = memMatch ? memMatch[1].trim() : '';
    rawReply = cleanHumanText(rawReply);
    if (rawReply.includes('[IGNORE]')) { sess.addLog('تجاهل رسالة من ' + person.name); sess.liveActivity = 'في انتظار الرسائل...'; return; }
    let mode = sess.db.replyMode || 'auto';
    if (mode === 'random') { const r = Math.random(); mode = r < 0.45 ? 'text' : r < 0.85 ? 'voice' : 'both'; }
    const sendVoice = mode === 'voice' || mode === 'both' || (mode === 'auto' && hasVoice);
    const sendText = mode === 'text' || mode === 'both' || (mode === 'auto' && !hasVoice);
    const totalMs = (sess.db.antiBanSpeed === 'safe' ? rand(5500, 10000) : rand(3000, 6000)) + Math.min(5500, rawReply.length * 45);
    if (sess.db.showTyping) sess.liveActivity = sendVoice ? 'يسجل أوديو لـ ' + person.name + '...' : 'يكتب لـ ' + person.name + '...';
    for (let el = 0; el < totalMs; el += 4000) { if (sess.db.showTyping) try { await sess.sock.sendPresenceUpdate(sendVoice ? 'recording' : 'composing', jid); } catch {} await sleep(Math.min(4000, totalMs - el)); }
    if (sendText) {
      const bubbles = splitIntoHumanBubbles(sess, rawReply);
      for (let i = 0; i < bubbles.length; i++) {
        if (i > 0) { if (sess.db.showTyping) try { await sess.sock.sendPresenceUpdate('composing', jid); } catch {} await sleep(rand(1500, 2600)); }
        if (sess.db.showTyping) try { await sess.sock.sendPresenceUpdate('paused', jid); } catch {}
        const s = await sess.sock.sendMessage(jid, { text: bubbles[i] }); if (s?.key?.id) sess.botMessageIds.add(s.key.id);
      }
      sess.db.stats.outgoing += 1; sess.addLog('رد نصي إلى ' + person.name);
    }
    if (sendVoice) {
      try {
        if (sendText && sess.db.showTyping) { try { await sess.sock.sendPresenceUpdate('recording', jid); } catch {} await sleep(1800); }
        const ogg = await textToVoice(sess, rawReply);
        if (sess.db.showTyping) try { await sess.sock.sendPresenceUpdate('paused', jid); } catch {}
        const s = await sess.sock.sendMessage(jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true }); if (s?.key?.id) sess.botMessageIds.add(s.key.id);
        sess.db.stats.outgoing += 1; sess.addLog('رد صوتي إلى ' + person.name);
      } catch {}
    }
    saveMemoryTurn(sess, num, userMsg, rawReply, newFact);
  } catch {} finally { sess.liveActivity = isSleepingNow(sess) ? 'في وضع النوم والراحة 😴' : 'في انتظار الرسائل...'; }
}
async function startWhatsApp(sess, phone = '', useCode = false) {
  if (sess.isStarting) return; sess.isStarting = true;
  try {
    const { state, saveCreds } = await useMultiFileAuthState(sess.authDir);
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({ version, auth: state, logger: pino({ level: 'silent' }), browser: Browsers.ubuntu('Chrome'), printQRInTerminal: false, markOnlineOnConnect: false });
    sess.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) sess.latestQrImage = await QRCode.toDataURL(qr);
      if (connection === 'open') { sess.waConnected = true; sess.latestQrImage = ''; sess.latestPairingCode = ''; sess.addLog('واتساب متصل بنجاح'); }
      if (connection === 'close') { sess.waConnected = false; if (lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) setTimeout(() => startWhatsApp(sess), 4000); }
    });
    if (useCode && phone && !state.creds.registered) setTimeout(async () => { try { sess.latestPairingCode = await sock.requestPairingCode(phone); } catch {} }, 2500);
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      const msg = messages[0]; if (!msg?.message) return;
      const jid = msg.key.remoteJid; if (!jid || jid === 'status@broadcast') return;
      if (msg.key.fromMe) { if (!sess.botMessageIds.has(msg.key.id)) { sess.manualPauseMap.set(jid, Date.now() + 30 * 60 * 1000); sess.addLog('تدخل يدوي: إيقاف مؤقت 30د في المحادثة'); } return; }
      if (!sess.botRunning) return;
      if (isSleepingNow(sess)) { sess.liveActivity = 'في وضع النوم والراحة 😴'; return; }
      if ((sess.manualPauseMap.get(jid) || 0) > Date.now()) return;
      const isGroup = jid.endsWith('@g.us'); if (isGroup && sess.db.groupMode === 'off') return;
      const num = (isGroup ? msg.key.participant : jid).split('@')[0];
      const person = getPersonContext(sess, num, msg.pushName);
      if (person.ignored) return;
      const m = msg.message, isVoice = !!m.audioMessage, isImage = !!m.imageMessage, isPdf = m.documentMessage?.mimetype === 'application/pdf';
      const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.documentMessage?.caption || '';
      if (!text && !isVoice && !isImage && !isPdf) return;
      if (isGroup && sess.db.groupMode === 'mention' && !['venox', 'فينكس', 'فينوكس'].some((w) => text.toLowerCase().includes(w))) return;
      let mediaItem = null;
      if (isVoice || isImage || isPdf) {
        try {
          const buf = await downloadMediaMessage(msg, 'buffer', {});
          if (buf && buf.length < 8 * 1024 * 1024) {
            const mime = isVoice ? (m.audioMessage.mimetype || 'audio/ogg') : isImage ? (m.imageMessage.mimetype || 'image/jpeg') : 'application/pdf';
            mediaItem = { mimeType: mime.split(';')[0], base64: buf.toString('base64') };
          }
        } catch {}
      }
      sess.db.stats.incoming += 1; sess.addLog('وارد من ' + person.name);
      const ex = sess.pendingBuffers.get(jid);
      if (ex) { clearTimeout(ex.timer); if (text) ex.texts.push(text); if (mediaItem) ex.media.push(mediaItem); ex.keys.push(msg.key); if (isVoice) ex.hasVoice = true; ex.timer = setTimeout(() => processHumanReply(sess, jid), 3500); }
      else { sess.pendingBuffers.set(jid, { num, senderLabel: person.name, texts: text ? [text] : [], media: mediaItem ? [mediaItem] : [], keys: [msg.key], hasVoice: isVoice, timer: setTimeout(() => processHumanReply(sess, jid), 3500) }); }
    });
  } finally { sess.isStarting = false; }
}
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, X-Venox-User');
  res.header('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.header('Access-Control-Expose-Headers', 'X-Venox-User');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  req.uid = resolveUid(req, res);
  req.sess = getUserSession(req.uid);
  next();
});
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.all(['/status', '/api/status'], (req, res) => {
  const s = req.sess;
  res.json({ ok: true, uid: req.uid, connected: true, running: s.botRunning, sleeping: isSleepingNow(s), whatsapp_connected: s.waConnected, live_activity: isSleepingNow(s) ? 'في وضع النوم والراحة 😴' : s.liveActivity, keys_count: s.db.keys.length, contacts_count: s.db.contacts.length, stats: s.db.stats, logs: s.db.logs, qr_image: s.latestQrImage, pairing_code: s.latestPairingCode });
});
app.all(['/control', '/api/control'], (req, res) => { const s = req.sess, a = String(req.body?.action || ''); if (a === 'start') s.botRunning = true; if (a === 'stop') s.botRunning = false; s.saveDb(); res.json({ ok: true, running: s.botRunning }); });
app.all(['/pair', '/api/pair'], async (req, res) => {
  const s = req.sess, b = Object.assign({}, req.query, req.body), a = String(b.action || 'status').toLowerCase(), ph = String(b.phone || '').replace(/[^0-9]/g, '');
  if (a === 'unlink') { if (s.sock) try { await s.sock.logout(); } catch {} fs.rmSync(s.authDir, { recursive: true, force: true }); fs.mkdirSync(s.authDir, { recursive: true }); s.waConnected = false; s.latestQrImage = ''; s.latestPairingCode = ''; return res.json({ ok: true }); }
  if (a !== 'status' && !s.waConnected) { startWhatsApp(s, ph, a.includes('code')); await sleep(2500); }
  res.json({ ok: true, connected: s.waConnected, qr_image: s.latestQrImage, pairing_code: s.latestPairingCode });
});
app.all(['/keys', '/api/keys'], async (req, res) => {
  const s = req.sess, b = Object.assign({}, req.query, req.body), a = String(b.action || (req.method === 'POST' ? 'add' : 'list')).toLowerCase();
  if (!Array.isArray(s.db.disabledModels)) s.db.disabledModels = [];
  if (a === 'add' && b.key) { const prov = detectProvider(b.key), disc = await discoverModels(prov, b.key); s.db.keys.push({ id: Date.now().toString(), provider: prov, key: b.key.trim(), masked: maskKey(b.key), models: disc.models, endpoint: disc.endpoint }); s.saveDb(); }
  else if (a === 'delete') { s.db.keys = s.db.keys.filter((k) => k.id !== String(b.id)); s.saveDb(); }
  else if (a === 'refresh_models') { for (const k of s.db.keys) { const disc = await discoverModels(k.provider || detectProvider(k.key), k.key); k.models = disc.models; k.endpoint = disc.endpoint; } s.saveDb(); }
  else if (a === 'select_best_light') { const allM = [...new Set(s.db.keys.flatMap((k) => k.models || []))]; s.db.disabledModels = allM.filter((m) => /pro|ultra|thinking|70b|90b|405b|large|max|opus|sonnet/i.test(m)); s.saveDb(); }
  else if (a === 'toggle_model' && b.model) { const m = String(b.model); if (s.db.disabledModels.includes(m)) s.db.disabledModels = s.db.disabledModels.filter((x) => x !== m); else s.db.disabledModels.push(m); s.saveDb(); }
  else if (a === 'test' && b.key) { const prov = detectProvider(b.key), disc = await discoverModels(prov, b.key); try { const rep = await callSingleKey(s, { provider: prov, key: b.key.trim(), models: disc.models, endpoint: disc.endpoint }, 'أجب: شغال', 'تست'); return res.json({ ok: true, message: 'شغال (' + prov + ') - ' + disc.models.length + ' نموذج: ' + rep }); } catch (e) { return res.json({ ok: false, message: 'خطأ: ' + e.message }); } }
  const allModels = [...new Set(s.db.keys.flatMap((k) => k.models || []))];
  res.json({ ok: true, keys: s.db.keys.map((k) => ({ id: k.id, provider: k.provider, masked: k.masked + ' (' + (k.models || []).length + ' نموذج)' })), models: allModels.map((name) => ({ name, enabled: !s.db.disabledModels.includes(name) })) });
});
app.all(['/contacts', '/api/contacts'], (req, res) => {
  const s = req.sess, b = Object.assign({}, req.query, req.body), a = String(b.action || (req.method === 'POST' ? 'add' : 'list')).toLowerCase();
  if (a === 'add' && b.name && b.phone) { const cleanPh = String(b.phone).replace(/[^0-9]/g, ''); s.db.contacts = s.db.contacts.filter((c) => c.phone.replace(/[^0-9]/g, '') !== cleanPh); s.db.contacts.push({ id: Date.now().toString(), name: String(b.name).trim(), phone: cleanPh, notes: String(b.notes || '').trim(), ignored: !!b.ignored }); s.saveDb(); }
  else if (a === 'toggle') { const c = s.db.contacts.find((x) => x.id === String(b.id)); if (c) c.ignored = !c.ignored; s.saveDb(); }
  else if (a === 'delete') { s.db.contacts = s.db.contacts.filter((c) => c.id !== String(b.id)); s.saveDb(); }
  res.json({ ok: true, contacts: s.db.contacts.map((c) => Object.assign({}, c, { autoFacts: (s.db.memories?.[c.phone.replace(/[^0-9]/g, '')]?.autoFacts || []) })) });
});
app.all(['/settings', '/api/settings'], (req, res) => {
  const s = req.sess;
  if (req.method === 'POST') { for (const f of ['replyMode', 'voiceName', 'groupMode', 'reactionsEnabled', 'fierceDefense', 'antiBanSpeed', 'markRead', 'showTyping', 'splitMessages', 'sleepEnabled', 'wakeTime', 'sleepTime', 'customInstructions', 'ownerSecrets']) { if (req.body[f] !== undefined) s.db[f] = req.body[f]; } s.saveDb(); }
  res.json({ ok: true, settings: s.db });
});
app.all(['/voice-preview', '/api/voice-preview'], async (req, res) => {
  try { const mp3 = await textToVoice(req.sess, 'أهلا! هادي تجربة للصوت ديالي بالدارجة المغربية، كيف جاك؟', req.body?.voiceName || req.sess.db.voiceName || 'Charon', true); res.json({ ok: true, audioBase64: mp3.toString('base64') }); }
  catch (e) { res.json({ ok: false, message: e.message }); }
});
app.all(['/chat', '/api/chat'], async (req, res) => {
  const s = req.sess, b = Object.assign({}, req.query, req.body), a = String(b.action || 'send').toLowerCase();
  if (a === 'clear') { s.db.chatHistory = []; s.saveDb(); return res.json({ ok: true, messages: [] }); }
  if (a === 'history') return res.json({ ok: true, messages: s.db.chatHistory });
  const msg = String(b.message || '').trim();
  const m = msg.match(/^صيفط\s+ل[ـ]?\s*([^\s]+)\s+(.+)$/);
  if (m && s.waConnected && s.sock) {
    const f = s.db.contacts.find((c) => c.name.includes(m[1].trim()));
    const num = f ? f.phone.replace(/[^0-9]/g, '') : m[1].replace(/[^0-9]/g, '');
    if (num.length >= 9) {
      const j = num + '@s.whatsapp.net';
      try { await s.sock.sendPresenceUpdate('composing', j); } catch {} await sleep(1800);
      const sent = await s.sock.sendMessage(j, { text: m[2].trim() }); if (sent?.key?.id) s.botMessageIds.add(sent.key.id);
      const rep = 'تم الإرسال إلى ' + (f ? f.name : num);
      s.db.chatHistory.push({ sender: 'user', text: msg }, { sender: 'assistant', text: rep }); s.saveDb();
      return res.json({ ok: true, reply: rep });
    }
  }
  const rep = cleanHumanText(await askAI(s, msg));
  s.db.chatHistory.push({ sender: 'user', text: msg }, { sender: 'assistant', text: rep }); s.saveDb();
  res.json({ ok: true, reply: rep });
});
const PORT = process.env.PORT || (process.env.PORT || 7860);
app.listen(PORT, '0.0.0.0', () => console.log('VENOX Multi-User Ready on :' + PORT));
