'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const config = require('./config');

const FISH_MODEL_ID = 'ef387f44931d4ab6a3f959a083c9fbb1';
const VOICE_DIR = fs.existsSync(path.join(path.dirname(process.execPath), 'voice_models'))
  ? path.join(path.dirname(process.execPath), 'voice_models')
  : path.join(process.env.LOCALAPPDATA || '', 'Programs', 'capri-desktop', 'voice_models');

let logger = (...args) => console.warn(...args);
function setLogger(fn) {
  if (typeof fn === 'function') logger = fn;
}

function getPythonExe() {
  const localApp = process.env.LOCALAPPDATA || '';
  for (const ver of ['Python314', 'Python313', 'Python312', 'Python311', 'Python310']) {
    const p1 = path.join(localApp, 'Programs', 'Python', ver, 'python.exe');
    if (localApp && fs.existsSync(p1)) return p1;
    const p2 = path.join('C:\\', ver, 'python.exe');
    if (fs.existsSync(p2)) return p2;
  }
  return 'python.exe';
}

function cleanApiKey(raw) {
  return String(raw || '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
}

function getFishApiKey() {
  const envKey = cleanApiKey(process.env.FISH_API_KEY);
  if (envKey) return envKey;
  try {
    let key = cleanApiKey(config.load().fishApiKey);
    if (!key) key = cleanApiKey(config.load(true).fishApiKey);
    return key;
  } catch {
    return '';
  }
}

async function synthesizeFishDirect(apiKey, cleanText) {
  const url = 'https://api.fish.audio/v1/tts';
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const timeoutMs = attempt === 0 ? 9000 : 12000;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: cleanText,
          reference_id: FISH_MODEL_ID,
          format: 'mp3',
          normalize: true,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 100) {
          return { ok: true, audio: buf.toString('base64'), type: 'audio/mp3', engine: 'fish_audio_node' };
        }
        lastErr = 'empty audio body';
      } else {
        const body = await res.text().catch(() => '');
        lastErr = `HTTP ${res.status}: ${body.slice(0, 180)}`;
        if ([401, 402, 403].includes(res.status)) break;
      }
    } catch (err) {
      lastErr = err.message || String(err);
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
  }
  logger('[tts] Fish Audio (Node) failed:', lastErr);
  return { ok: false, error: lastErr };
}

/**
 * Синтезирует речь для текста ответа Капри:
 * 1. Прямой Fish Audio API на чистом Node.js (работает без Python, если задан fishApiKey в config.json)
 * 2. Кастомный скрипт voice_models/custom_tts.py (если есть на ПК)
 * 3. Локальный API сервер на http://127.0.0.1:8000/tts
 * 4. Встроенный edge-tts (если установлен Python edge-tts)
 */
async function synthesize(text) {
  if (!text || typeof text !== 'string') return { ok: false, error: 'Empty text' };

  const cleanText = text
    .replace(/\[\[.*?\]\]/g, '')
    .replace(/[`*_~#]/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .trim();

  if (!cleanText) return { ok: false, error: 'No speakable text' };

  // Вариант 1: Прямой Fish Audio из Node.js (0 зависимостей Python!)
  let fishError = '';
  const fishKey = getFishApiKey();
  if (fishKey) {
    const direct = await synthesizeFishDirect(fishKey, cleanText);
    if (direct.ok) return direct;
    fishError = direct.error || 'Fish Audio request failed';
  }

  // Вариант 2: Пользовательский скрипт модели (voice_models/custom_tts.py)
  const customScript = path.join(VOICE_DIR, 'custom_tts.py');
  if (fs.existsSync(customScript)) {
    try {
      const output = await runCustomTts(customScript, cleanText);
      if (output) {
        if (output.startsWith('{')) {
          try {
            const parsed = JSON.parse(output);
            if (parsed.fish_error) {
              fishError = fishError || parsed.fish_error;
              logger('[tts] Fish Audio failed, fell back to', parsed.engine, 'reason:', parsed.fish_error);
            }
            if (parsed.audio) return { ok: true, audio: parsed.audio, type: parsed.type || 'audio/mp3', engine: parsed.engine || 'custom', fishError };
          } catch {}
        }
        return { ok: true, audio: output, type: 'audio/mp3', engine: 'custom', fishError };
      }
    } catch (e) {
      logger('[tts] custom model error:', e.message);
    }
  }

  // Вариант 3: Локальный API сервер (например, Silero/AllTalk/XTTS на 127.0.0.1:8000)
  try {
    const res = await fetch(`http://127.0.0.1:8000/tts?text=${encodeURIComponent(cleanText)}`, {
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      return { ok: true, audio: buf.toString('base64'), type: 'audio/wav', engine: 'local', fishError };
    }
  } catch {}

  // Вариант 4: Встроенный генератор edge-tts (по языку текста)
  try {
    const voiceName = /[а-яА-ЯёЁ]/.test(cleanText) ? 'ru-RU-SvetlanaNeural' : 'en-US-AvaNeural';
    logger('[tts] using built-in edge-tts fallback:', voiceName);
    const tmpFile = path.join(os.tmpdir(), `capri_voice_${Date.now()}.mp3`);
    await new Promise((resolve, reject) => {
      execFile(getPythonExe(), ['-m', 'edge_tts', '--voice', voiceName, '--text', cleanText, '--write-media', tmpFile], { windowsHide: true, timeout: 15000 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (fs.existsSync(tmpFile)) {
      const data = fs.readFileSync(tmpFile);
      try { fs.unlinkSync(tmpFile); } catch {}
      return { ok: true, audio: data.toString('base64'), type: 'audio/mp3', engine: 'edge_tts', fishError };
    }
  } catch (err) {
    logger('[tts] edge-tts error:', err.message);
  }

  return { ok: false, error: fishError || 'TTS unavailable', fishError };
}

function runCustomTts(scriptPath, text) {
  return new Promise((resolve, reject) => {
    execFile(getPythonExe(), [scriptPath, text], { maxBuffer: 15 * 1024 * 1024, timeout: 30000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(stdout.trim());
    });
  });
}

module.exports = { synthesize, setLogger, VOICE_DIR, getFishApiKey };
