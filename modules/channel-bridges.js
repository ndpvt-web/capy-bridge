/**
 * channel-bridges.js - Lightweight messaging bridges for Jarvis Brain
 *
 * Forwards messages from WhatsApp/Telegram/Discord directly to
 * the Brain /brain/query endpoint. No duplicate agent runtime,
 * no duplicate memory, no bloat.
 *
 * RAM footprint: ~60MB total for all 3 bridges
 * Dependencies: @whiskeysockets/baileys, grammy, discord.js
 *
 * Usage: require('./modules/channel-bridges')(app, brainEndpoint);
 */

// Using native fetch (Node 22+)
const path = require('path');
const fs = require('fs');

// Bridge state
const bridges = {
  whatsapp: { enabled: false, status: 'idle', messagesReceived: 0, messagesReplied: 0 },
  telegram: { enabled: false, status: 'idle', messagesReceived: 0, messagesReplied: 0 },
  discord:  { enabled: false, status: 'idle', messagesReceived: 0, messagesReplied: 0 },
};

/**
 * Forward a message to Jarvis Brain and get the response
 */
async function queryBrain(text, channel, sender, brainUrl, token) {
  try {
    const res = await fetch(brainUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: text,
        context: { channel, sender, timestamp: Date.now() },
      }),
      timeout: 120000,
    });
    const data = await res.json();
    return data.response || data.text || 'Brain returned no response.';
  } catch (err) {
    console.error(`[Bridge:${channel}] Brain query failed:`, err.message);
    return `Error: ${err.message}`;
  }
}

/**
 * WhatsApp Bridge via Baileys
 * Requires: npm install @whiskeysockets/baileys
 */
async function startWhatsApp(brainUrl, token) {
  try {
    const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
    const authDir = path.join(__dirname, '..', 'wa-auth');
    if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const sock = makeWASocket({
      auth: state,
      printQRInTerminal: true,
      browser: ['Jarvis', 'Desktop', '2.0'],
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        bridges.whatsapp.status = 'awaiting_qr_scan';
        console.log('[Bridge:WhatsApp] QR code displayed in terminal. Scan with WhatsApp.');
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code !== DisconnectReason.loggedOut) {
          console.log('[Bridge:WhatsApp] Disconnected, reconnecting...');
          bridges.whatsapp.status = 'reconnecting';
          setTimeout(() => startWhatsApp(brainUrl, token), 5000);
        } else {
          bridges.whatsapp.status = 'logged_out';
          console.log('[Bridge:WhatsApp] Logged out. Delete wa-auth/ and restart to re-pair.');
        }
      }
      if (connection === 'open') {
        bridges.whatsapp.status = 'connected';
        bridges.whatsapp.enabled = true;
        console.log('[Bridge:WhatsApp] Connected!');
      }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        const text = msg.message.conversation
          || msg.message.extendedTextMessage?.text
          || msg.message.imageMessage?.caption;
        if (!text) continue;

        bridges.whatsapp.messagesReceived++;
        const sender = msg.key.remoteJid;
        console.log(`[Bridge:WhatsApp] ${sender}: ${text.slice(0, 80)}`);

        const reply = await queryBrain(text, 'whatsapp', sender, brainUrl, token);
        bridges.whatsapp.messagesReplied++;

        await sock.sendMessage(sender, { text: reply });
      }
    });

    return sock;
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') {
      bridges.whatsapp.status = 'not_installed';
      console.log('[Bridge:WhatsApp] @whiskeysockets/baileys not installed. Run: npm install @whiskeysockets/baileys');
    } else {
      bridges.whatsapp.status = 'error';
      console.error('[Bridge:WhatsApp] Error:', err.message);
    }
    return null;
  }
}

/**
 * Telegram Bridge via Grammy
 * Requires: npm install grammy
 * Set TELEGRAM_BOT_TOKEN in .env
 */
async function startTelegram(brainUrl, token) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    bridges.telegram.status = 'no_token';
    console.log('[Bridge:Telegram] No TELEGRAM_BOT_TOKEN in .env. Skipping.');
    return null;
  }

  try {
    const { Bot } = require('grammy');
    const bot = new Bot(botToken);

    bot.on('message:text', async (ctx) => {
      bridges.telegram.messagesReceived++;
      const text = ctx.message.text;
      const sender = `${ctx.from.first_name || ''} ${ctx.from.last_name || ''}`.trim() || ctx.from.username || String(ctx.from.id);
      console.log(`[Bridge:Telegram] ${sender}: ${text.slice(0, 80)}`);

      const reply = await queryBrain(text, 'telegram', sender, brainUrl, token);
      bridges.telegram.messagesReplied++;

      await ctx.reply(reply);
    });

    bot.start();
    bridges.telegram.enabled = true;
    bridges.telegram.status = 'connected';
    console.log('[Bridge:Telegram] Bot started!');
    return bot;
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') {
      bridges.telegram.status = 'not_installed';
      console.log('[Bridge:Telegram] grammy not installed. Run: npm install grammy');
    } else {
      bridges.telegram.status = 'error';
      console.error('[Bridge:Telegram] Error:', err.message);
    }
    return null;
  }
}

/**
 * Discord Bridge via discord.js
 * Requires: npm install discord.js
 * Set DISCORD_BOT_TOKEN in .env
 */
async function startDiscord(brainUrl, token) {
  const botToken = process.env.DISCORD_BOT_TOKEN;
  if (!botToken) {
    bridges.discord.status = 'no_token';
    console.log('[Bridge:Discord] No DISCORD_BOT_TOKEN in .env. Skipping.');
    return null;
  }

  try {
    const { Client, GatewayIntentBits } = require('discord.js');
    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
    });

    client.on('ready', () => {
      bridges.discord.enabled = true;
      bridges.discord.status = 'connected';
      console.log(`[Bridge:Discord] Logged in as ${client.user.tag}`);
    });

    client.on('messageCreate', async (message) => {
      if (message.author.bot) return;
      // Only respond to DMs or when mentioned
      const isDM = !message.guild;
      const isMentioned = message.mentions.has(client.user);
      if (!isDM && !isMentioned) return;

      bridges.discord.messagesReceived++;
      const text = message.content.replace(/<@!?\d+>/g, '').trim();
      if (!text) return;

      const sender = `${message.author.username}#${message.author.discriminator}`;
      console.log(`[Bridge:Discord] ${sender}: ${text.slice(0, 80)}`);

      const reply = await queryBrain(text, 'discord', sender, brainUrl, token);
      bridges.discord.messagesReplied++;

      await message.reply(reply);
    });

    await client.login(botToken);
    return client;
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') {
      bridges.discord.status = 'not_installed';
      console.log('[Bridge:Discord] discord.js not installed. Run: npm install discord.js');
    } else {
      bridges.discord.status = 'error';
      console.error('[Bridge:Discord] Error:', err.message);
    }
    return null;
  }
}

/**
 * Initialize all bridges and add status endpoint
 */
module.exports = function initChannelBridges(app, options = {}) {
  const brainUrl = options.brainUrl || `http://127.0.0.1:${process.env.CAPY_BRIDGE_PORT || 7888}/brain/query`;
  const token = options.token || process.env.CAPY_BRIDGE_TOKEN || '';

  console.log('[Bridges] Initializing channel bridges...');

  // Start bridges (non-blocking, fail gracefully)
  if (process.env.WHATSAPP_ENABLED === '1' || process.env.WHATSAPP_ENABLED === 'true') {
    startWhatsApp(brainUrl, token);
  } else {
    bridges.whatsapp.status = 'disabled';
    console.log('[Bridge:WhatsApp] Disabled. Set WHATSAPP_ENABLED=1 in .env to enable.');
  }

  if (process.env.TELEGRAM_BOT_TOKEN) {
    startTelegram(brainUrl, token);
  } else {
    bridges.telegram.status = 'disabled';
    console.log('[Bridge:Telegram] Disabled. Set TELEGRAM_BOT_TOKEN in .env to enable.');
  }

  if (process.env.DISCORD_BOT_TOKEN) {
    startDiscord(brainUrl, token);
  } else {
    bridges.discord.status = 'disabled';
    console.log('[Bridge:Discord] Disabled. Set DISCORD_BOT_TOKEN in .env to enable.');
  }

  // Health/status endpoint
  app.get('/bridges/status', (req, res) => {
    res.json({
      bridges,
      totalReceived: Object.values(bridges).reduce((a, b) => a + b.messagesReceived, 0),
      totalReplied: Object.values(bridges).reduce((a, b) => a + b.messagesReplied, 0),
    });
  });

  console.log('[Bridges] Channel bridges initialized. Status: GET /bridges/status');
};
