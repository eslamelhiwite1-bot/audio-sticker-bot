// Audio Sticker â clean implementation, written from scratch.
// Idea: a normal WhatsApp sticker is a WebP. WhatsApp also supports
// stickers with sound by embedding an audioMessage inside the
// stickerMessage (field 210 in the Baileys proto). This file does
// that embedding, converts the media with ffmpeg/sharp, and keeps
// a short 60-second session: first the picture/video, then the audio.

import { prepareWAMessageMedia, proto, downloadMediaMessage, downloadContentFromMessage } from 'baileys'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import ffmpegStatic from 'ffmpeg-static'

const execFileAsync = promisify(execFile)

export const MAX_AUDIO_SECONDS = 25
export const SESSION_SECONDS = 60

// One pending sticker per user, keyed by chat+sender.
export const sessions = new Map()

// --- proto patch: let a sticker carry an audioMessage -----------------
let patched = false
export function patchProto() {
  if (patched) return
  const M = proto?.Message
  if (!M?.StickerMessage) return

  const origEncode = M.StickerMessage.encode
  M.StickerMessage.encode = function (message, writer) {
    const audio = message?.audioMessage
    if (audio) delete message.audioMessage
    const w = origEncode.call(this, message, writer)
    if (audio && M.AudioMessage) {
      message.audioMessage = audio
      M.AudioMessage.encode(audio, w.uint32(210).fork()).ldelim()
    }
    return w
  }
  patched = true
}

// --- media helpers ------------------------------------------------------
function tmpFile(prefix, ext) {
  return path.join(os.tmpdir(), `${prefix}_${randomBytes(6).toString('hex')}.${ext}`)
}

async function runFfmpeg(args) {
  return execFileAsync(process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg', ['-y', ...args])
}

export async function imageToWebp(buffer) {
  try {
    const sharp = (await import('sharp')).default
    return await sharp(buffer).rotate().resize(512, 512, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    }).webp({ quality: 82 }).toBuffer()
  } catch {
    const inp = tmpFile('img', 'jpg')
    const out = tmpFile('img', 'webp')
    try {
      await fs.writeFile(inp, buffer)
      await runFfmpeg(['-i', inp, '-vf',
        'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1',
        '-c:v', 'libwebp', '-q:v', '80', '-an', out])
      return await fs.readFile(out)
    } finally {
      await fs.unlink(inp).catch(() => {})
      await fs.unlink(out).catch(() => {})
    }
  }
}

export async function videoToAnimatedWebp(buffer) {
  const inp = tmpFile('vid', 'mp4')
  const out = tmpFile('vid', 'webp')
  try {
    await fs.writeFile(inp, buffer)
    // Try a few quality levels until the result fits WhatsApp's ~880KB sticker limit.
    for (const [fps, q] of [[10, 50], [8, 36], [6, 24], [5, 16]]) {
      await runFfmpeg(['-i', inp, '-t', String(MAX_AUDIO_SECONDS),
        '-vf', `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1`,
        '-c:v', 'libwebp', '-lossless', '0', '-compression_level', '6',
        '-q:v', String(q), '-loop', '0', '-preset', 'picture', '-an', '-vsync', '0', out])
      const webp = await fs.readFile(out)
      if (webp.length <= 880 * 1024) return webp
    }
    return await fs.readFile(out)
  } finally {
    await fs.unlink(inp).catch(() => {})
    await fs.unlink(out).catch(() => {})
  }
}

function exifPayload(packname, author) {
  const json = {
    'sticker-pack-id': 'com.audio-sticker-bot',
    'sticker-pack-name': String(packname || ''),
    'sticker-pack-publisher': String(author || ''),
    emojis: ['ð'],
  }
  const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00])
  const body = Buffer.from(JSON.stringify(json), 'utf-8')
  const exif = Buffer.concat([header, body])
  exif.writeUIntLE(body.length, 14, 4)
  return exif
}

export async function addExif(webpBuffer, packname, author) {
  const exif = exifPayload(packname, author)
  try {
    const mod = await import('node-webpmux')
    const Image = mod.default?.Image || mod.Image || mod.default
    const img = new Image()
    await img.load(webpBuffer)
    img.exif = exif
    return await img.save(null)
  } catch {
    return webpBuffer // EXIF is nice-to-have; the sticker works without it.
  }
}

export async function audioToOggOpus(buffer, ext = 'mp3') {
  const inp = tmpFile('aud', ext)
  const out = tmpFile('aud', 'ogg')
  try {
    await fs.writeFile(inp, buffer)
    const { stderr } = await runFfmpeg(['-i', inp, '-vn', '-map', '0:a:0',
      '-t', String(MAX_AUDIO_SECONDS), '-af', 'aresample=48000:async=1:first_pts=0',
      '-c:a', 'libopus', '-b:a', '48k', '-vbr', 'on', '-compression_level', '10',
      '-ac', '1', '-ar', '48000', '-application', 'audio',
      '-avoid_negative_ts', 'make_zero', '-f', 'ogg', out])
    const ogg = await fs.readFile(out)
    if (!ogg || ogg.length < 200) throw new Error('Audio is empty or too short.')
    const m = [...String(stderr || '').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)]
    const seconds = m.length
      ? Number(m[m.length - 1][1]) * 3600 + Number(m[m.length - 1][2]) * 60 + Number(m[m.length - 1][3])
      : 0
    return { ogg, seconds }
  } finally {
    await fs.unlink(inp).catch(() => {})
    await fs.unlink(out).catch(() => {})
  }
}

function waveform(seed, length = 64) {
  const wf = Buffer.alloc(length)
  for (let i = 0; i < length; i++) wf[i] = 18 + ((seed?.[(i * 19 + 7) % seed.length] ?? i * 11) % 76)
  return wf
}

// --- sending ------------------------------------------------------------
export async function sendAudioSticker(client, chat, stickerBuffer, isAnimated, audioBuffer, audioExt, fallbackSeconds = 0) {
  patchProto()
  const { ogg, seconds } = await audioToOggOpus(audioBuffer, audioExt)
  const { audioMessage } = await prepareWAMessageMedia(
    { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true },
    { upload: client.waUploadToServer },
  )
  audioMessage.seconds = Math.max(1, Math.min(MAX_AUDIO_SECONDS, Math.round(seconds || fallbackSeconds || 5)))
  audioMessage.ptt = true
  audioMessage.mimetype = 'audio/ogg; codecs=opus'
  if (!audioMessage.waveform?.length) audioMessage.waveform = waveform(ogg)

  const prepared = await prepareWAMessageMedia(
    { sticker: stickerBuffer, isAnimated },
    { upload: client.waUploadToServer },
  )
  prepared.stickerMessage.isAnimated = Boolean(isAnimated)
  prepared.stickerMessage.audioMessage = audioMessage

  await client.relayMessage(chat, {
    __proto__: prepared,
    audioStickerMessage: { message: prepared },
    messageContextInfo: { messageSecret: randomBytes(32) },
  }, {})
}

export async function downloadBuffer(msg, client) {
  try {
    const buf = await downloadMediaMessage(msg, 'buffer', {}, {
      logger: { info: () => {}, error: () => {}, warn: () => {} },
      reuploadRequest: client?.updateMediaMessage,
    })
    if (buf?.length) return buf
  } catch {}
  // Fallback: stream the media directly.
  const container = msg.message || {}
  const type = Object.keys(container).find(k => /Message$/.test(k)) || ''
  const media = container[type]
  if (media?.mediaKey) {
    const kind = type.replace('Message', '').toLowerCase()
    const stream = await downloadContentFromMessage(media, kind)
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    return Buffer.concat(chunks)
  }
  return null
}

