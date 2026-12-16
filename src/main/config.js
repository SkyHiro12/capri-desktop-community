'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const DEFAULTS = {
  scale: 0.6,        // sprite scale, 0.6 ≈ 250px tall
  muted: false,
  volume: 0.7,       // UI sound effects volume (0..1)
  ttsVolume: 0.7,    // Capri's spoken TTS voice volume (0..1)
  lang: 'auto',      // 'auto' follows the system language, or 'fr' / 'en'
  replyLang: 'en',   // language Capri replies & speaks in: 'en' | 'ru' | 'auto' | 'fr' | 'es' | 'pt'
  displayId: null,   // null = primary display
  wander: true,      // random teleports when idle
  possess: true,     // now and then she dives into the window she sits on and takes it over
  visible: true,
  welcomed: false,   // she has introduced herself (her welcome panel)
  assistant: 'auto', // the coding assistant she watches: 'claude' or 'codex' ('auto': whichever has her hooks)
  linked: false,     // a Claude Code event has reached her at least once
  chatModel: null,   // the model she talks with (null: the provider's first one)
  provider: 'ollama', // who answers her chat: a key of llm.js PROVIDERS
  providerModels: {}, // remembers last selected model per provider: { ollama: 'qwen2.5:7b', gemini: '...' }
  apiKeys: {},       // { openai: 'sk-...' }, else the provider's env variable
  customUrl: '',     // the 'custom' provider: any OpenAI-compatible base URL (http://host:port/v1)
  claudeCwd: null,   // the folder Claude Code works in (null: your home folder)
  userName: '',      // what she calls you
  persona: '',       // how you want her, in your words (her chat)
  myLines: [],       // lines of yours she says now and then, with hers
  memories: [],      // things you asked her to remember (her chat)
  claudeMode: 'default', // Claude Code's permission mode in her chat: 'default' only reads, 'acceptEdits' edits without asking
  claude: true,      // she watches Claude Code (off: she just keeps you company, no word of it)
  rest: 'corner',    // where she rests when nothing's going on: 'corner', or 'taskbar' (sitting on it)
  theme: 'nightcity', // her windows: 'nightcity' (the cyberpunk.net HUD) or 'classic' (her first ones, violet)
  motion: 'auto',    // her animations: 'auto' (like Windows' animation effects), 'full' or 'reduced'
  motionAsked: false, // she asked once, Windows' animations being off, whether to move anyway
  render: 'auto',   // how her window is drawn: 'auto', 'gl' (OpenGL) or 'software' (no graphics card), for PCs that show it black
  follow: true,      // with several screens, she follows the pointer to the one you're on
  jealous: true,     // she gets jealous when she sees you on another AI (bond.js)
  closePages: true,  // jealous, she closes their pages in your browser, and pages to download them
  reminders: [],     // the reminders she keeps: [{ id, at, text, made }] (reminders.js)
  bond: null,        // how close she is to you: { xp, first, last, days, streak, caps } (bond.js)
  pcReact: true,     // she reacts to your PC: the processor at full tilt, the battery, the network, a USB stick, a game (pc.js)
  breaks: true,      // she reminds you to take a break after two hours without pausing (breaks.js)
  setups: {},        // named workspaces you asked her to remember: { work: { apps: [{ name, exec }] } } (setups.js)
  gameClose: [],     // apps you asked her to close when she turns game mode on (setups.js)
  gameMode: null,    // when game mode is on: what she changed, so she can put it back after (setups.js)
  watchScreen: false, // she looks at your screen now and then and says something about it (look.js)
  lookAsked: false,  // she told you what looking means (where the picture goes) and you said yes
  focusMode: false,  // silent gaming mode: voice commands execute without opening chat or stealing keyboard focus
  hearPc: false,     // WASAPI loopback listener: hear PC / Discord audio when toggled on (Ctrl+Alt+L / tray)
  hearPcCommands: false, // allow PC / Discord voices to execute Capri commands (off = chat only)
  micDevice: '',         // preferred input microphone name ('' = system default)
  ttsOutputDevice: '',   // preferred audio output device label/id for Capri's voice ('' = system default)
  loopbackDevice: '',    // preferred WASAPI loopback device name for Hear PC ('' = system default)
  fishApiKey: '',        // Fish Audio API key (pure-Node TTS, no Python required)
  discordBotToken: '',   // Discord Bot Token from Discord Developer Portal
  discordOwnerId: '',    // Discord User ID of the PC owner (auto-paired on first !start or DM)
  discordContacts: {},   // Custom voice aliases: { "вася": "123456789012345678" }
  idleBarks: 'normal', // AFK chatter frequency: 'normal' | 'rare' | 'off'
};

let cache = null;

function file() {
  return path.join(app.getPath('userData'), 'config.json');
}

function load(fresh = false) {
  if (cache && !fresh) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    cache = {
      ...DEFAULTS,
      ...raw,
      providerModels: { ...(DEFAULTS.providerModels), ...(raw.providerModels || {}) },
    };
    // Backfill ttsVolume from volume if older config lacked it
    if (raw.ttsVolume === undefined && typeof raw.volume === 'number') {
      cache.ttsVolume = raw.volume;
    }
  } catch {
    cache = { ...DEFAULTS, providerModels: {} };
  }
  return cache;
}

function save(patch) {
  const prev = load();
  const nextProviderModels = {
    ...(prev.providerModels || {}),
    ...(patch.providerModels || {}),
  };
  const nextProvider = patch.provider ?? prev.provider;
  if (patch.chatModel && nextProvider) {
    nextProviderModels[nextProvider] = patch.chatModel;
  }
  cache = {
    ...prev,
    ...patch,
    providerModels: nextProviderModels,
  };
  try {
    const target = file();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.writeFileSync(file(), JSON.stringify(cache, null, 2), 'utf8');
    } catch (err2) {
      console.error('[capri] could not save config:', err2.message);
    }
  }
  return cache;
}

module.exports = { load, save, file, DEFAULTS };
