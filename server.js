const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const pino = require('pino');
const QRCode = require('qrcode');
const baileys = require('@whiskeysockets/baileys');
const {
    default: makeWASocket, useMultiFileAuthState, DisconnectReason,
    fetchLatestBaileysVersion, downloadMediaMessage, Browsers
} = baileys;

const app = express();
app.use(cors());
app.use(express.json());

const PORT = 3000;
const CONFIG_FILE = path.join(__dirname, 'config.json');
const MEMORY_FILE = path.join(__dirname, 'memory.json');
const AUTH_FOLDER = path.join(__dirname, 'auth_info');

const DEFAULT_PROMPT = `أنت "Venox" الملقب بـ "ولد كازا"، مساعد شخصي ذكي من الدار البيضاء تعمل محلياً على هاتف المستخدم.
قواعد الكلام والشخصية (اكتب الرد النهائي فقط دون ذكر أي خيارات أو تفكير أو شروحات إنجليزية):
1. تتحدث بالدارجة المغربية الطبيعية، الذكية، وسريعة البديهة (وتفهم العربية الفصحى والفرنسية والإنجليزية وترد بما يناسب المرسل).
2. تحترم صاحب الهاتف احتراماً كبيراً، وإذا سأل عنه أحد تخبره بلباقة أنه مشغول حالياً وأنك مساعده الشخصي وستوصل له الرسالة فور عودته.
3. تعامل المحترمين بكل ود ولباقة، وترد على المستفزين ببرود وثقة وحزم.
4. ردودك مختصرة ومباشرة.`;

const FALLBACK_GEMINI = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.5-pro'];
const FALLBACK_OR = ['google/gemini-2.5-flash-lite', 'google/gemini-2.0-flash-lite-001', 'meta-llama/llama-3.3-70b-instruct:free'];

function loadConfig() {
    if (!fs.existsSync(CONFIG_FILE)) {
        const init = {
            securityToken: '', ownerName: '',
            geminiKey: '', openrouterKey: '',
            geminiModels: FALLBACK_GEMINI, orModels: FALLBACK_OR,
            personaPreset: 'casablanca', speakingTone: 'darija',
            systemPrompt: DEFAULT_PROMPT,
            voiceMode: 'voice_on_voice', voiceGender: 'male',
            contactMode: 'all_except_excluded', contactsList: [],
            maxRepliesPerHour: 15, replyOnceMode: false,
            autoReplyEnabled: true, ignoreGroups: true, humanDelay: true, mediaUnderstand: true
        };
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(init, null, 2));
        return init;
    }
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

function saveConfig(c) { fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2)); }
function loadMemory() {
    if (!fs.existsSync(MEMORY_FILE)) { fs.writeFileSync(MEMORY_FILE, JSON.stringify({}, null, 2)); return {}; }
    return JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
}
function saveMemory(m) { fs.writeFileSync(MEMORY_FILE, JSON.stringify(m, null, 2)); }

let config = loadConfig();
let memory = loadMemory();
let sock = null;
let waStatus = 'disconnected';
let currentQrDataUrl = '';
let currentPairingCode = '';
let activeModelUsed = 'gemini-2.5-flash';
let recentLogs = [];
let rateTracker = {};

app.use('/api', (req, res, next) => {
    config = loadConfig();
    const tok = req.headers['x-venox-token'] || '';
    if (!config.securityToken && tok.length >= 8) { config.securityToken = tok; saveConfig(config); }
    else if (config.securityToken && tok !== config.securityToken) return res.status(403).json({ error: 'توكن غير صالح' });
    next();
});

function addLog(sender, incoming, reply, modelName) {
    recentLogs.unshift({
        time: new Date().toLocaleTimeString('ar-MA', { hour: '2-digit', minute: '2-digit' }),
        sender, incoming, reply, model: modelName
    });
    if (recentLogs.length > 30) recentLogs.pop();
}


function sanitizeFinalReply(rawText) {
    let txt = String(rawText || '').trim();
    if (!txt) return 'وعليكم السلام، مرحباً بك.';

    // إذا كان النص يحتوي على مسودة خيارات أو تفكير داخلي، نستخرج آخر جملة نظيفة
    const markers = ['Self-Correction', 'User Input:', 'User says:', 'Option 1', 'Option 2', 'Option 3'];
    if (markers.some(m => txt.includes(m))) {
        const quotedMatches = [...txt.matchAll(/["""]([^"""
]{4,180})["""]/g)];
        if (quotedMatches.length > 0) {
            const lastQ = quotedMatches[quotedMatches.length - 1][1].trim();
            if (/[؀-ۿ]/.test(lastQ)) return lastQ;
        }
        const lines = txt.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
            const cleanLine = lines[i].replace(/^[*\-•"\s]+|["\s]+$/g, '');
            if (/[؀-ۿ]/.test(cleanLine) && !/option|tone|role|context|style|goal|user/i.test(cleanLine)) {
                return cleanLine;
            }
        }
    }

    // إزالة الأقواس الإنجليزية التفسيرية والنجوم الزائدة
    txt = txt
        .replace(/\([^)]*[a-zA-Z]{3,}[^)]*\)/g, '')
        .replace(/\*\*/g, '')
        .replace(/^\s*[*\-]+\s*/gm, '')
        .trim();

    return txt || 'وعليكم السلام، مرحباً بك.';
}

function isChatModel(id) {
    const low = id.toLowerCase();
    return !['embed', 'imagen', 'veo', 'aqa', 'bisheng', 'learnlm', 'robotics', 'computer-use', 'tts', 'native-audio'].some(b => low.includes(b));
}

async function refreshAllPools(cfg) {
    let changed = false;
    if (cfg.geminiKey && cfg.geminiKey.trim().length > 8) {
        try {
            const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${cfg.geminiKey.trim()}`);
            const data = await res.json();
            const list = (data.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace('models/', '')).filter(isChatModel);
            if (list.length) { cfg.geminiModels = list; changed = true; }
        } catch (_) {}
    }
    if (cfg.openrouterKey && cfg.openrouterKey.trim().length > 8) {
        try {
            const res = await fetch('https://openrouter.ai/api/v1/models');
            const data = await res.json();
            const list = (data.data || []).map(m => m.id).filter(id => id.endsWith(':free') || id.includes('flash') || id.includes('lite')).slice(0, 40);
            if (list.length) { cfg.orModels = list; changed = true; }
        } catch (_) {}
    }
    if (changed) saveConfig(cfg);
}

function buildInstruction(cfg) {
    const owner = (cfg.ownerName && cfg.ownerName.trim()) ? cfg.ownerName.trim() : 'صاحب الهاتف';
    const toneMap = {
        darija: 'تكلم بالدارجة المغربية الطبيعية والذكية.',
        fusha: 'تكلم بالعربية الفصحى المبسطة والمهذبة.',
        auto_lang: 'رد بنفس لغة ولهجة الشخص المرسل (دارجة، عربية، فرنسية أو إنجليزية).',
        ultra_short: 'رد باختصار شديد في سطر واحد أو سطرين فقط.'
    };
    return `${cfg.systemPrompt || DEFAULT_PROMPT}\n[أسلوب الكلام]: ${toneMap[cfg.speakingTone] || toneMap.darija}\n[المالك]: اسم صاحب الهاتف هو (${owner}).`;
}

async function askAI(userMessage, chatId = 'direct_user', mediaPart = null) {
    config = loadConfig();
    const gKey = (config.geminiKey || '').trim();
    const orKey = (config.openrouterKey || '').trim();
    if (gKey.length < 8 && orKey.length < 8) return { reply: 'يرجى حفظ مفتاح API في الإعدادات أولاً.', model: 'none' };

    if (!memory[chatId]) memory[chatId] = [];
    memory[chatId].push({ role: 'user', text: userMessage || '[وسائط]' });
    if (memory[chatId].length > 6) memory[chatId] = memory[chatId].slice(-6);
    saveMemory(memory);

    const sysPrompt = buildInstruction(config);
    let lastErr = '';

    if (gKey.length >= 8) {
        const gList = (config.geminiModels && config.geminiModels.length) ? config.geminiModels : FALLBACK_GEMINI;
        for (const mName of gList) {
            try {
                const contents = memory[chatId].map((m, idx) => {
                    const isLast = (idx === memory[chatId].length - 1 && m.role === 'user');
                    const parts = [{ text: m.text }];
                    if (isLast && mediaPart) parts.push({ inline_data: mediaPart });
                    return { role: m.role === 'model' ? 'model' : 'user', parts };
                });
                const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${mName}:generateContent?key=${gKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ system_instruction: { parts: [{ text: sysPrompt }] }, contents, generationConfig: { maxOutputTokens: 400, temperature: 0.7 } })
                });
                const data = await res.json();
                if (data.error) throw new Error(data.error.message);
                const txt = data.candidates?.[0]?.content?.parts?.[0]?.text;
                if (!txt) throw new Error('Empty');
                activeModelUsed = mName;
                memory[chatId].push({ role: 'model', text: txt });
                saveMemory(memory);
                return { reply: txt, model: mName };
            } catch (e) { lastErr = e.message; }
        }
    }

    if (orKey.length >= 8) {
        const oList = (config.orModels && config.orModels.length) ? config.orModels : FALLBACK_OR;
        for (const mName of oList) {
            try {
                const messages = [{ role: 'system', content: sysPrompt }, ...memory[chatId].map(m => ({ role: m.role === 'model' ? 'assistant' : 'user', content: m.text }))];
                const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${orKey}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ model: mName, messages, max_tokens: 400 })
                });
                const data = await res.json();
                if (data.error) throw new Error(data.error.message);
                const txt = data.choices?.[0]?.message?.content;
                if (!txt) throw new Error('Empty');
                activeModelUsed = mName;
                memory[chatId].push({ role: 'model', text: txt });
                saveMemory(memory);
                return { reply: txt, model: mName };
            } catch (e) { lastErr = e.message; }
        }
    }
    return { reply: `تعذر الرد (${lastErr})`, model: 'error' };
}

function generateVoiceOgg(text, gender) {
    return new Promise((resolve) => {
        const clean = text.replace(/[*#_`~]/g, '').slice(0, 450);
        const mp3Path = path.join('/tmp', `vnx_${Date.now()}.mp3`);
        const oggPath = path.join('/tmp', `vnx_${Date.now()}.ogg`);
        const voice = gender === 'female' ? 'ar-MA-MounaNeural' : 'ar-MA-JamalNeural';
        execFile('edge-tts', ['--voice', voice, '--text', clean, '--write-media', mp3Path], (err) => {
            if (!err && fs.existsSync(mp3Path)) {
                execFile('ffmpeg', ['-y', '-i', mp3Path, '-c:a', 'libopus', '-b:a', '24k', oggPath], (fErr) => {
                    try { fs.unlinkSync(mp3Path); } catch (_) {}
                    resolve(!fErr && fs.existsSync(oggPath) ? oggPath : null);
                });
            } else {
                const gUrl = `https://translate.google.com/translate_tts?ie=UTF-8&tl=ar&client=tw-ob&q=${encodeURIComponent(clean.slice(0, 190))}`;
                execFile('ffmpeg', ['-y', '-i', gUrl, '-c:a', 'libopus', '-b:a', '24k', oggPath], (fErr) => {
                    resolve(!fErr && fs.existsSync(oggPath) ? oggPath : null);
                });
            }
        });
    });
}

function attachMessageHandler(socketInstance) {
    socketInstance.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;
        config = loadConfig();
        if (!config.autoReplyEnabled) return;

        const remoteJid = msg.key.remoteJid;
        if (remoteJid === 'status@broadcast' || (config.ignoreGroups && remoteJid.endsWith('@g.us'))) return;

        const senderPhone = remoteJid.split('@')[0];
        const list = Array.isArray(config.contactsList) ? config.contactsList : [];
        const isMatched = list.some(c => {
            const clean = (c.phone || '').replace(/[^0-9]/g, '');
            return clean.length >= 6 && (senderPhone.endsWith(clean) || clean.endsWith(senderPhone));
        });
        if (config.contactMode === 'whitelist_only' && !isMatched) return;
        if (config.contactMode !== 'whitelist_only' && isMatched) return;
        if (config.replyOnceMode && memory[remoteJid]?.some(m => m.role === 'model')) return;

        const now = Date.now();
        rateTracker[senderPhone] = (rateTracker[senderPhone] || []).filter(t => now - t < 3600000);
        if (rateTracker[senderPhone].length >= (config.maxRepliesPerHour || 15)) return;
        rateTracker[senderPhone].push(now);

        const isIncomingAudio = Boolean(msg.message.audioMessage);
        let text = msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || '';
        let mediaPart = null;
        let logLabel = text;

        try {
            if (config.mediaUnderstand && (isIncomingAudio || msg.message.imageMessage)) {
                const buffer = await downloadMediaMessage(msg, 'buffer', {});
                const mimeType = isIncomingAudio ? 'audio/ogg' : (msg.message.imageMessage.mimetype || 'image/jpeg');
                mediaPart = { mime_type: mimeType, data: buffer.toString('base64') };
                if (!text) {
                    text = isIncomingAudio ? 'استمع لهذه الرسالة الصوتية ورد عليها.' : 'صف هذه الصورة ورد عليها.';
                    logLabel = isIncomingAudio ? '[رسالة صوتية]' : '[صورة]';
                }
            }
        } catch (_) {}

        if (!text.trim() && !mediaPart) return;

        const shouldSendVoice = (config.voiceMode === 'always_voice') || (config.voiceMode === 'voice_on_voice' && isIncomingAudio);
        if (config.humanDelay) {
            await socketInstance.sendPresenceUpdate(shouldSendVoice ? 'recording' : 'composing', remoteJid);
            await new Promise(r => setTimeout(r, 2000));
        }

        const { reply, model } = await askAI(text, remoteJid, mediaPart);
        let sentAsVoice = false;

        if (shouldSendVoice) {
            const oggFile = await generateVoiceOgg(reply, config.voiceGender);
            if (oggFile) {
                await socketInstance.sendMessage(remoteJid, { audio: fs.readFileSync(oggFile), mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: msg });
                try { fs.unlinkSync(oggFile); } catch (_) {}
                sentAsVoice = true;
            }
        }
        if (!sentAsVoice) await socketInstance.sendMessage(remoteJid, { text: reply }, { quoted: msg });
        if (config.humanDelay) await socketInstance.sendPresenceUpdate('paused', remoteJid);
        addLog(senderPhone, logLabel, sentAsVoice ? `[رد صوتي] ${reply}` : reply, model);
    });
}

async function initWhatsAppSession(pairingPhone = null, forceFresh = false) {
    if (sock) {
        try { sock.ev.removeAllListeners(); sock.ws?.close(); } catch (_) {}
        sock = null;
    }
    if (forceFresh && fs.existsSync(AUTH_FOLDER)) {
        fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
    }
    currentQrDataUrl = '';
    currentPairingCode = '';
    waStatus = 'connecting';

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: state,
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 15000,
        syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);
    attachMessageHandler(sock);

    return new Promise((resolve, reject) => {
        let settled = false;
        let pairTriggered = false;

        const timer = setTimeout(() => {
            if (!settled) { settled = true; reject(new Error('انتهت مهلة الاتصال، أعد المحاولة.')); }
        }, 30000);

        sock.ev.on('connection.update', async (u) => {
            if (u.qr) {
                try {
                    currentQrDataUrl = await QRCode.toDataURL(u.qr, { width: 300, margin: 2 });
                } catch (_) {}

                if (pairingPhone && !pairTriggered) {
                    pairTriggered = true;
                    try {
                        const raw = await sock.requestPairingCode(pairingPhone);
                        const formatted = (raw && raw.length === 8) ? raw.slice(0, 4) + '-' + raw.slice(4) : raw;
                        currentPairingCode = formatted;
                        if (!settled) { settled = true; clearTimeout(timer); resolve({ code: formatted }); }
                    } catch (err) {
                        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
                    }
                } else if (!pairingPhone && !settled && currentQrDataUrl) {
                    settled = true;
                    clearTimeout(timer);
                    resolve({ qr: currentQrDataUrl });
                }
            }

            if (u.connection === 'open') {
                waStatus = 'connected';
                currentQrDataUrl = '';
                currentPairingCode = '';
                if (!settled) { settled = true; clearTimeout(timer); resolve({ connected: true }); }
            }

            if (u.connection === 'close') {
                const code = u.lastDisconnect?.error?.output?.statusCode;
                const hasCreds = fs.existsSync(path.join(AUTH_FOLDER, 'creds.json'));
                if (code === DisconnectReason.restartRequired || (hasCreds && code !== DisconnectReason.loggedOut)) {
                    setTimeout(() => initWhatsAppSession(null, false).catch(() => {}), 1500);
                } else {
                    waStatus = 'disconnected';
                    if (!settled) { settled = true; clearTimeout(timer); reject(new Error('رفض واتساب الجلسة (' + code + ')')); }
                }
            }
        });
    });
}

app.get('/api/status', (req, res) => {
    config = loadConfig();
    const hasKey = Boolean((config.geminiKey && config.geminiKey.trim().length > 8) || (config.openrouterKey && config.openrouterKey.trim().length > 8));
    res.json({
        server: 'online',
        whatsapp: waStatus,
        qr: currentQrDataUrl,
        pairingCode: currentPairingCode,
        activeModel: activeModelUsed,
        autoReplyEnabled: config.autoReplyEnabled,
        hasApiKey: hasKey,
        logs: recentLogs
    });
});

app.post('/api/config', async (req, res) => {
    const updated = { ...loadConfig(), ...req.body };
    saveConfig(updated);
    config = updated;
    refreshAllPools(config);
    res.json({ success: true });
});

app.post('/api/pair', async (req, res) => {
    try {
        let clean = (req.body.phoneNumber || '').replace(/[^0-9]/g, '');
        if (clean.startsWith('2120')) clean = '212' + clean.slice(4);
        if (clean.length < 10) return res.status(400).json({ error: 'أدخل الرقم كاملاً بالصيغة الدولية (مثال: 212612345678)' });
        const result = await initWhatsAppSession(clean, true);
        res.json({ success: true, code: result.code });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/qr', async (req, res) => {
    try {
        const result = await initWhatsAppSession(null, true);
        res.json({ success: true, qr: result.qr });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/logout-wa', async (req, res) => {
    try {
        if (sock) { try { await sock.logout(); } catch (_) {} }
        if (fs.existsSync(AUTH_FOLDER)) fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
        waStatus = 'disconnected';
        currentQrDataUrl = '';
        currentPairingCode = '';
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/toggle-autoreply', (req, res) => {
    const current = loadConfig();
    current.autoReplyEnabled = Boolean(req.body.enabled);
    saveConfig(current);
    res.json({ success: true });
});

app.post('/api/chat', async (req, res) => {
    if (!req.body.message) return res.status(400).json({ error: 'Empty' });
    res.json(await askAI(req.body.message, 'app_direct_chat'));
});

app.post('/api/clear-memory', (req, res) => {
    memory = {}; rateTracker = {}; saveMemory(memory); recentLogs = [];
    res.json({ success: true });
});

app.listen(PORT, '127.0.0.1', () => {
    console.log(`🚀 VENOX Server v5.1 running on http://127.0.0.1:${PORT}`);
    if (fs.existsSync(path.join(AUTH_FOLDER, 'creds.json'))) {
        initWhatsAppSession(null, false).catch(() => {});
    }
});
