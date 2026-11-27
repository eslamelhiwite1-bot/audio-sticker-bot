// Audio Sticker Bot — clean, single-feature WhatsApp bot (Baileys).
// Usage:
//   1. Reply to a photo with  .audiosticker
//   2. Bot opens a 60-second session, then send / reply with an audio
//      (voice note, MP3, or a video — max 25 seconds)
//   Or in one go: reply to a video (max 25s) with .audiosticker
//   and the video's own sound becomes the sticker sound.
//   Cancel a session with:  .audiosticker batal

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from 'baileys'
import pino from 'pino'
import fs from 'node:fs'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { config } from './config.js'
import {
  sessions, SESSION_SECONDS, MAX_AUDIO_SECONDS,
  imageToWebp, videoToAnimatedWebp, addExif,
  downloadBuffer, sendAudioSticker,
} from './lib/audio-sticker.js'

const logger = pino({ level: 'silent' })

function mediaKind(msg) {
  const m = msg?.message || {}
  if (m.imageMessage) return 'image'
  if (m.videoMessage) return 'video'
  if (m.audioMessage) return 'audio'
  if (m.stickerMessage) return 'webp'
  if (m.documentMessage) {
    const mime = String(m.documentMessage.mimetype || '')
    if (/image|video|audio|webp/.test(mime)) return mime.startsWith('video') ? 'video' : mime.startsWith('audio') ? 'audio' : mime.includes('webp') ? 'webp' : 'image'
  }
  return null
}

function quotedMsg(msg) {
  const ctx = msg?.message?.extendedTextMessage?.contextInfo
    || msg?.message?.imageMessage?.contextInfo
    || msg?.message?.videoMessage?.contextInfo
    || msg?.message?.audioMessage?.contextInfo
  return ctx?.quotedMessage ? { message: ctx.quotedMessage, key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, fromMe: false, participant: ctx.participant } } : null
}

function textOf(msg) {
  const m = msg?.message || {}
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || ''
}

async function reply(sock, msg, text) {
  await sock.sendMessage(msg.key.remoteJid, { text }, { quoted: msg })
}

async function react(sock, msg, emoji) {
  await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }).catch(() => {})
}

function sessionKey(msg) {
  return `${msg.key.remoteJid}:${msg.key.participant || msg.key.remoteJid}`
}

let startCount = 0
async function startBot() {
  startCount++
  if (startCount > 3) { console.log('⛔ Stopped after 3 attempts — connection keeps closing.'); return }
  const { state, saveCreds } = await useMultiFileAuthState('sessions')
  const { version } = await fetchLatestBaileysVersion()
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || ''
  const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined
  console.log(`Attempt ${startCount}: connecting via proxy: ${proxyUrl ? 'yes' : 'no'}`)
  const sock = makeWASocket({ version, auth: state, logger, printQRInTerminal: !config.usePairingCode, agent })

  sock.ev.on('creds.update', saveCreds)

  if (config.usePairingCode && !state.creds.registered) {
    if (!config.pairingNumber) {
      console.log('⚠️  Put your WhatsApp number in config.js (pairingNumber) first, then run again.')
    } else {
      const requestCode = async (attempt) => {
        try {
          const code = await sock.requestPairingCode(config.pairingNumber)
          console.log('\n🔑 Pairing code:', code)
          console.log('WhatsApp → Linked devices → Link with phone number → enter this code\n')
        } catch (e) {
          console.error('Pairing failed (attempt ' + attempt + '):', e?.message || e)
          try { fs.appendFileSync('/tmp/pair.log', new Date().toISOString() + ' attempt ' + attempt + ': ' + (e?.message || e) + ' ' + JSON.stringify(e?.output || {}) + '\n') } catch {}
          if (attempt < 40 && !sock.authState.creds.registered) setTimeout(() => requestCode(attempt + 1), 6000)
        }
      }
      setTimeout(() => requestCode(1), 6000)
    }
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    console.log('connection.update:', connection, lastDisconnect?.error?.message || lastDisconnect?.error?.output?.statusCode || '')
    if (connection === 'open') console.log('✅ Connected — Audio Sticker Bot is ready.')
    if (connection === 'close') {
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut
      console.log('Connection closed. Reconnect:', shouldReconnect)
      if (shouldReconnect) setTimeout(startBot, 5000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue
      try { await handleMessage(sock, msg) } catch (e) { console.error('[handler]', e) }
    }
  })
}

async function handleMessage(sock, msg) {
  const chat = msg.key.remoteJid
  const body = textOf(msg).trim()
  const isCommand = new RegExp(`^\\${config.prefix}?(audiosticker|saudio)\\b`, 'i').test(body)
  const quoted = quotedMsg(msg)
  const ownKind = mediaKind(msg)
  const quotedKind = quoted ? mediaKind(quoted) : null
  const key = sessionKey(msg)
  const session = sessions.get(key)

  // Step 2: an audio arrives while a session is open — finish the sticker.
  if (session && !session.processing && (ownKind === 'audio' || quotedKind === 'audio')) {
    const audioMsg = ownKind === 'audio' ? msg : quoted
    const audioKind = ownKind === 'audio' ? ownKind : quotedKind
    session.processing = true
    await react(sock, msg, '⏳')
    try {
      const audioBuf = await downloadBuffer(audioMsg, sock)
      if (!audioBuf?.length) throw new Error('Could not download the audio.')
      const ext = /ogg|opus/i.test(audioMsg.message?.audioMessage?.mimetype || '') ? 'ogg' : 'mp3'
      await sendAudioSticker(sock, chat, session.stickerBuffer, session.isAnimated, audioBuf, ext, 0)
      sessions.delete(key)
      await react(sock, msg, '✅')
    } catch (e) {
      session.processing = false
      await react(sock, msg, '❌')
      await reply(sock, msg, `❌ Failed: ${e?.message || e}`)
    }
    return
  }

  if (!isCommand) return

  const arg = body.replace(new RegExp(`^\\${config.prefix}?(audiosticker|saudio)\\s*`, 'i'), '').trim()
  if (/^(batal|cancel)$/i.test(arg)) {
    if (!session) return reply(sock, msg, '⚠️ No active audio-sticker session.')
    sessions.delete(key)
    return reply(sock, msg, '✅ Session cancelled.')
  }
  if (!session && ownKind !== 'image' && ownKind !== 'video' && ownKind !== 'webp' && quotedKind !== 'image' && quotedKind !== 'video' && quotedKind !== 'webp') {
    return reply(sock, msg,
      `✦ *AUDIO STICKER* ✦\n` +
      `Make a sticker that plays sound when tapped (max ${MAX_AUDIO_SECONDS}s).\n\n` +
      `1. Reply to a photo with \`${config.prefix}audiosticker\`\n` +
      `2. Then send an audio / voice note within ${SESSION_SECONDS}s\n\n` +
      `Or reply to a video (max ${MAX_AUDIO_SECONDS}s) — its own sound is used.\n` +
      `Custom pack: \`${config.prefix}audiosticker PackName|Author\``)
  }

  const visualMsg = ['image', 'video', 'webp'].includes(ownKind) ? msg : quoted
  const visualKind = ['image', 'video', 'webp'].includes(ownKind) ? ownKind : quotedKind
  await react(sock, msg, '⏳')
  try {
    const [pack, author] = arg.includes('|') ? arg.split('|').map(s => s.trim()) : [arg, '']
    const buf = await downloadBuffer(visualMsg, sock)
    if (!buf?.length) throw new Error('Could not download the photo/video.')
    if (visualKind === 'video' && (visualMsg.message?.videoMessage?.seconds || 0) > MAX_AUDIO_SECONDS) {
      throw new Error(`Video must be max ${MAX_AUDIO_SECONDS} seconds.`)
    }
    const rawWebp = visualKind === 'video' ? await videoToAnimatedWebp(buf)
      : visualKind === 'webp' ? buf : await imageToWebp(buf)
    const stickerBuffer = await addExif(rawWebp, pack || config.packName, author || config.author)
    const isAnimated = visualKind === 'video' || visualKind === 'webp'

    // Video: use its own audio straight away.
    if (visualKind === 'video') {
      try {
        await sendAudioSticker(sock, chat, stickerBuffer, true, buf, 'mp4', visualMsg.message?.videoMessage?.seconds || 0)
        await react(sock, msg, '✅')
        return
      } catch { /* fall through to the session flow */ }
    }

    const timer = setTimeout(() => {
      if (sessions.has(key)) {
        sessions.delete(key)
        sock.sendMessage(chat, { text: `⏰ Session expired (${SESSION_SECONDS}s). Send the photo again.` }, { quoted: msg }).catch(() => {})
      }
    }, SESSION_SECONDS * 1000)
    sessions.set(key, { stickerBuffer, isAnimated, timer, processing: false, expiresAt: Date.now() + SESSION_SECONDS * 1000 })
    await reply(sock, msg,
      `✦ *AUDIO STICKER SESSION* ✦\n` +
      `Photo saved. Now send an audio / voice note (max ${MAX_AUDIO_SECONDS}s) within ${SESSION_SECONDS}s.\n` +
      `Cancel: \`${config.prefix}audiosticker batal\``)
  } catch (e) {
    await react(sock, msg, '❌')
    await reply(sock, msg, `❌ Failed: ${e?.message || e}`)
  }
}

// Minimal HTTP server so the platform health check on PORT (default 3000)
// passes and the container is not restarted. Serves a tiny status page.
import http from 'node:http'
const PORT = Number(process.env.PORT || 3000)
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('audio-sticker-bot ok')
}).listen(PORT, '0.0.0.0', () => console.log('HTTP health server on :' + PORT))

startBot()
