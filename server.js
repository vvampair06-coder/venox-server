const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = 3000;
const CONFIG_FILE = path.join(__dirname, 'config.json');
const MEMORY_FILE = path.join(__dirname, 'memory.json');
const AUTH_FOLDER = path.join(__dirname, 'auth_info');

const DEFAULT_SYSTEM_PROMPT = `أنت "Venox" الملقب بـ "ولد كازا"، مساعد شخصي ذكي من الدار البيضاء تعمل محلياً على هاتف المستخدم.
قواعد شخصيتك:
1. تتحدث بالدارجة المغربية الطبيعية، الذكية، وسريعة البديهة (وتفهم العربية الفصحى والفرنسية والإنجليزية وترد بما يناسب المرسل).
2. تحترم صاحب الهاتف احتراماً كبيراً، وإذا سأل عنه أحد تخبره بلباقة أنه مشغول حالياً وأنك مساعده الشخصي وستوصل له الرسالة فور عودته.
3. تعامل الأشخاص المحترمين بكل ود ولباقة وروح مرحة خفيفة.
4. إذا تطاول أحد أو تكلم بأسلوب مستفز أو غير محترم، ترد عليه ببرود وثقة وحزم يوقفه عند حده.
5. إجاباتك مختصرة، مباشرة، ومفيدة بدون ثرثرة طويلة.`;

function loadConfig() {
    if (!fs.existsSync(CONFIG_FILE)) {
        const init = {
            securityToken: '',
            ownerName: '',
            provider: 'gemini',
            apiKey: '',
            model: 'gemini-2.5-flash',
            systemPrompt: DEFAULT_SYSTEM_PROMPT,
            contactMode: 'all_except_excluded',
            contactsList: [],
            maxRepliesPerHour: 12,
            replyOnceMode: false,
            autoReplyEnabled: true,
            ignoreGroups: true,
            humanDelay: true,
            mediaUnderstand: true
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
let recentLogs = [];
let rateTracker = {};

// التحقق من توكن الحماية المحلي X-Venox-Token
app.use('/api', (req, res, next) => {
    config = loadConfig();
    const clientToken = req.headers['x-venox-token'] || '';
    if (!config.securityToken && clientToken.length >= 8) {
        config.securityToken = clientToken;
        saveConfig(config);
    } else if (config.securityToken && clientToken !== config.securityToken) {
        return res.status(403).json({ error: 'توكن الأمان غير مطابق' });
    }
    next();
});

function addLog(sender, incoming, reply) {
    recentLogs.unshift({
        time: new Date().toLocaleTimeString('ar-MA', { hour: '2-digit', minute: '2-digit' }),
        sender, incoming, reply
    });
    if (recentLogs.length > 30) recentLogs.pop();
}

function buildFinalPrompt(cfg) {
    const owner = (cfg.ownerName && cfg.ownerName.trim()) ? cfg.ownerName.trim() : 'صاحب الهاتف';
    return `${cfg.systemPrompt || DEFAULT_SYSTEM_PROMPT}\n\n[معلومات المالك]: اسم صاحب الهاتف الذي تعمل عنده هو (${owner}).`;
}

async function askAI(userMessage, chatId = 'direct_user', mediaPart = null) {
    config = loadConfig();
    if (!config.apiKey || config.apiKey.trim().length < 8) {
        return '⚠️ يرجى إدخال مفتاح API في إعدادات التطبيق أولاً.';
    }

    if (!memory[chatId]) memory[chatId] = [];
    memory[chatId].push({ role: 'user', text: userMessage || '[ملف وسائط]' });
    if (memory[chatId].length > 8) memory[chatId] = memory[chatId].slice(-8);
    saveMemory(memory);

    const fullSystemPrompt = buildFinalPrompt(config);

    try {
        if (config.provider === 'openrouter') {
            const messages = [
                { role: 'system', content: fullSystemPrompt },
                ...memory[chatId].map(m => ({ role: m.role === 'model' ? 'assistant' : 'user', content: m.text }))
            ];
            const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${config.apiKey.trim()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: config.model || 'google/gemini-2.0-flash-001', messages })
            });
            const data = await res.json();
            if (data.error) return `خطأ OpenRouter: ${data.error.message || JSON.stringify(data.error)}`;
            const reply = data.choices?.[0]?.message?.content || 'لم أتمكن من معالجة الطلب.';
            memory[chatId].push({ role: 'model', text: reply });
            saveMemory(memory);
            return reply;
        } else {
            const contents = memory[chatId].map((m, idx) => {
                const isLastUser = (idx === memory[chatId].length - 1 && m.role === 'user');
                const parts = [{ text: m.text }];
                if (isLastUser && mediaPart) parts.push({ inline_data: mediaPart });
                return { role: m.role === 'model' ? 'model' : 'user', parts };
            });

            const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.model || 'gemini-2.5-flash'}:generateContent?key=${config.apiKey.trim()}`;
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    system_instruction: { parts: [{ text: fullSystemPrompt }] },
                    contents
                })
            });
            const data = await res.json();
            if (data.error) return `خطأ Gemini: ${data.error.message}`;
            const reply = data.candidates?.[0]?.content?.parts?.[0]?.text || 'عذراً، لم أستطع توليد رد.';
            memory[chatId].push({ role: 'model', text: reply });
            saveMemory(memory);
            return reply;
        }
    } catch (err) {
        return `خطأ في الاتصال: ${err.message}`;
    }
}

async function startWhatsApp() {
    waStatus = 'connecting';
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: state,
        browser: ['Ubuntu', 'Chrome', '20.0.04']
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            waStatus = 'disconnected';
            if (lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
                setTimeout(startWhatsApp, 3000);
            }
        } else if (connection === 'open') {
            waStatus = 'connected';
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        config = loadConfig();
        if (!config.autoReplyEnabled) return;

        const remoteJid = msg.key.remoteJid;
        if (remoteJid === 'status@broadcast') return;
        if (config.ignoreGroups && remoteJid.endsWith('@g.us')) return;

        const senderPhone = remoteJid.split('@')[0];
        const list = Array.isArray(config.contactsList) ? config.contactsList : [];
        const isMatched = list.some(c => {
            const clean = (c.phone || '').replace(/[^0-9]/g, '');
            return clean.length >= 6 && (senderPhone.endsWith(clean) || clean.endsWith(senderPhone));
        });

        if (config.contactMode === 'whitelist_only' && !isMatched) return;
        if (config.contactMode !== 'whitelist_only' && isMatched) return;

        // وضع الرد مرة واحدة فقط
        if (config.replyOnceMode && memory[remoteJid] && memory[remoteJid].some(m => m.role === 'model')) return;

        // الحماية من السبام (الحد الأقصى في الساعة)
        const now = Date.now();
        rateTracker[senderPhone] = (rateTracker[senderPhone] || []).filter(t => now - t < 3600000);
        if (rateTracker[senderPhone].length >= (config.maxRepliesPerHour || 12)) return;
        rateTracker[senderPhone].push(now);

        let text = msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || '';
        let mediaPart = null;
        let logLabel = text;

        try {
            if (config.mediaUnderstand && (msg.message.audioMessage || msg.message.imageMessage)) {
                const buffer = await downloadMediaMessage(msg, 'buffer', {});
                const mimeType = msg.message.audioMessage ? 'audio/ogg' : (msg.message.imageMessage.mimetype || 'image/jpeg');
                mediaPart = { mime_type: mimeType, data: buffer.toString('base64') };
                if (!text) {
                    text = msg.message.audioMessage ? 'استمع لهذه الرسالة الصوتية ورد عليها بالدارجة المغربية.' : 'صف هذه الصورة ورد عليها.';
                    logLabel = msg.message.audioMessage ? '[رسالة صوتية]' : '[صورة]';
                }
            }
        } catch (e) {}

        if (!text.trim() && !mediaPart) return;

        if (config.humanDelay) {
            await sock.sendPresenceUpdate('composing', remoteJid);
            await new Promise(r => setTimeout(r, 2200));
        }

        const aiReply = await askAI(text, remoteJid, mediaPart);
        await sock.sendMessage(remoteJid, { text: aiReply }, { quoted: msg });

        if (config.humanDelay) await sock.sendPresenceUpdate('paused', remoteJid);
        const contactObj = list.find(c => senderPhone.endsWith((c.phone || '').replace(/[^0-9]/g, '')));
        addLog(contactObj ? `${contactObj.name} (${senderPhone})` : senderPhone, logLabel, aiReply);
    });
}

app.get('/api/status', (req, res) => {
    config = loadConfig();
    res.json({
        server: 'online',
        whatsapp: waStatus,
        model: config.model,
        autoReplyEnabled: config.autoReplyEnabled,
        hasApiKey: Boolean(config.apiKey && config.apiKey.trim().length > 8),
        logs: recentLogs
    });
});

app.post('/api/config', (req, res) => {
    const updated = { ...loadConfig(), ...req.body };
    saveConfig(updated);
    config = updated;
    res.json({ success: true });
});

app.post('/api/reset-token', (req, res) => {
    const current = loadConfig();
    current.securityToken = req.body.newToken || '';
    saveConfig(current);
    config = current;
    res.json({ success: true });
});

app.post('/api/test-ai', async (req, res) => {
    res.json({ reply: await askAI('قل: الاتصال بنموذج الذكاء الاصطناعي يعمل بنجاح!', 'test_ping') });
});

app.post('/api/toggle-autoreply', (req, res) => {
    const current = loadConfig();
    current.autoReplyEnabled = Boolean(req.body.enabled);
    saveConfig(current);
    config = current;
    res.json({ success: true });
});

app.post('/api/chat', async (req, res) => {
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Empty' });
    res.json({ reply: await askAI(message, 'app_direct_chat') });
});

app.post('/api/pair', async (req, res) => {
    try {
        const cleanNumber = (req.body.phoneNumber || '').replace(/[^0-9]/g, '');
        if (!cleanNumber) return res.status(400).json({ error: 'أدخل رقم الهاتف' });
        if (!sock) await startWhatsApp();
        await new Promise(r => setTimeout(r, 2000));
        const code = await sock.requestPairingCode(cleanNumber);
        res.json({ success: true, code });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/logout-wa', async (req, res) => {
    try {
        if (sock) await sock.logout();
        if (fs.existsSync(AUTH_FOLDER)) fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
        waStatus = 'disconnected';
        startWhatsApp();
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/clear-memory', (req, res) => {
    memory = {};
    rateTracker = {};
    saveMemory(memory);
    recentLogs = [];
    res.json({ success: true });
});

app.listen(PORT, '127.0.0.1', () => {
    console.log(`🚀 Venox Server v3.1 running on http://127.0.0.1:${PORT}`);
    startWhatsApp();
});
