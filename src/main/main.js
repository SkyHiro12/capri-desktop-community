'use strict';

function bootLog(msg) {
  try {
    const roaming = process.env.APPDATA || require('node:path').join(require('node:os').homedir(), 'AppData', 'Roaming');
    require('node:fs').appendFileSync(require('node:path').join(roaming, 'capri-desktop', 'capri.log'), `[${new Date().toISOString()}] [capri:boot] ${msg}\n`);
  } catch (e) { }
}
bootLog('main.js top reached');
process.on('uncaughtException', (err) => {
  bootLog('UNCAUGHT EXCEPTION: ' + (err && err.stack ? err.stack : err));
});
process.on('unhandledRejection', (reason) => {
  bootLog('UNHANDLED REJECTION: ' + (reason && reason.stack ? reason.stack : reason));
});

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const {
  app, BrowserWindow, Tray, Menu, ipcMain, screen, protocol, net, shell, globalShortcut, nativeImage, nativeTheme,
  clipboard, ClipboardItem, dialog, powerMonitor, desktopCapturer,
} = require('electron');
const { randomUUID } = require('node:crypto');
const { spawn, execSync } = require('node:child_process');

const config = require('./config');
const { TRAY, LANGS } = require('./labels');
const { createBridge } = require('./bridge');
const { startWindowWatch } = require('./windows');
const llm = require('./llm');
const ollama = require('./ollama');
const setup = require('./setup');
const apps = require('./apps');
const system = require('./system');
const launch = require('./launch');
const files = require('./files');
const tts = require('./tts');
const { ASSISTANTS, assistant } = require('./assistants');
const activeAssistant = () => assistant(config.load().assistant); // Claude Code or Codex
const activeHooks = () => activeAssistant().hooks;
const demoSteps = require('../../scripts/demo-sequence');

const ROOT = path.resolve(__dirname, '..', '..');
const DEV = process.argv.includes('--dev');
const PORT = Number(process.env.CAPRI_PORT) || 47823;
const SOUND_EXT = /\.(mp3|wav|ogg|m4a)$/i;

function getLogFile() {
  try {
    return path.join(app.getPath('userData'), 'capri.log');
  } catch {
    const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(roaming, 'capri-desktop', 'capri.log');
  }
}
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')}\n`;
  try { fs.appendFileSync(getLogFile(), line); } catch { }
  console.log(...args);
}

const OLLAMA_SITE = 'https://ollama.com';

protocol.registerSchemesAsPrivileged([
  { scheme: 'capri', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

app.commandLine.appendSwitch('disable-gpu-process-crash-limit');
app.commandLine.appendSwitch('disable-gpu-watchdog');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

let overlay = null;
let tray = null;
let trayMenu = null; // also what she opens when you right-click her
let demoTimer = null;
let windowWatch = null;
// the watcher only speaks when something changes: the overlay asks for this when it (re)loads
let lastWindows = null;
let chatModels = null; // the provider's models, as last seen (null: not reached)
let chatError = null;  // why not, when the provider said
let chatErrorCode = null; // 'nokey' or 'nourl': what her setup should ask for
// Ollama's cloud, as last seen: your account ({ name } or { signin }) and the models free with it
let cloud = { at: 0, account: null, free: [] };
const chats = new Map(); // id -> AbortController of an answer being streamed
const FRIEND_EDITION = false; // flipped to true automatically for the Friend installer (removes bots & VPN)
let audioMics = [];
let audioLoopbacks = [];
let audioOutputs = [];
let voiceStatus = { ready: false, device: '', error: '' };
let menuActionMap = new Map();

const games = require('./games');
const folders = require('./folders');
const pcControl = require('./pc_control');
const webTools = require('./web_tools');
const pcSearch = require('./pc_search');
const pcIndex = require('./pc_index');
const CapriDiscordBot = require('./discord');
let discordBot = null;

const userSoundsDir = () => path.join(app.getPath('userData'), 'sounds');
const userAnimationsDir = () => path.join(app.getPath('userData'), 'animations');

function ensureAnimationsDir() {
  const dir = userAnimationsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const assetsDir = path.join(ROOT, 'assets', 'capri');
    if (fs.existsSync(assetsDir)) {
      const files = fs.readdirSync(assetsDir);
      for (const file of files) {
        const dest = path.join(dir, file);
        if (!fs.existsSync(dest) || file.startsWith('intro-')) {
          fs.writeFileSync(dest, fs.readFileSync(path.join(assetsDir, file)));
        }
      }
    }
  } catch (err) {
    console.error('[capri] ensureAnimationsDir error:', err.message);
  }
  return dir;
}

// Her memory of your chats, across restarts: { history: [{ role, content }], claude: Claude Code's session }
const memoryFile = () => path.join(app.getPath('userData'), 'memory.json');
function readMemory() {
  try {
    return JSON.parse(fs.readFileSync(memoryFile(), 'utf8'));
  } catch {
    return {};
  }
}
function saveMemory(patch) {
  try {
    fs.writeFileSync(memoryFile(), JSON.stringify({ ...readMemory(), ...patch }));
  } catch (err) {
    console.error('[capri] could not save her memory:', err.message);
  }
}
function forgetChats() {
  llm.resetClaude();
  saveMemory({ history: [], claude: null });
  sendCommand('forget');
}

// capri://app/...        -> files of this repo
// capri://usersounds/... -> the user's own sound overrides
function serveProtocol() {
  protocol.handle('capri', (request) => {
    const url = new URL(request.url);
    const base = url.host === 'usersounds' ? userSoundsDir() : ROOT;
    const target = path.resolve(base, '.' + decodeURIComponent(url.pathname));
    if (target !== base && !target.startsWith(base + path.sep)) {
      return new Response('forbidden', { status: 403 });
    }
    return net.fetch(pathToFileURL(target).toString());
  });
}

// Your screens. In --dev with CAPRI_SCREENS=2 and only one screen, it's cut in two halves side by
// side, to try her going from one to the other without a second monitor.
function displays() {
  const real = screen.getAllDisplays();
  if (!DEV || process.env.CAPRI_SCREENS !== '2' || real.length > 1) return real;
  const d = screen.getPrimaryDisplay();
  const half = (r, i) => ({ x: r.x + Math.floor(r.width / 2) * i, y: r.y, width: Math.floor(r.width / 2), height: r.height });
  return [0, 1].map((i) => ({ ...d, id: d.id * 10 + i + 1, bounds: half(d.bounds, i), workArea: half(d.workArea, i), size: { width: Math.floor(d.size.width / 2), height: d.size.height } }));
}

// The screen a point (DIP) is on, else the nearest one.
function displayAt(p) {
  const all = displays();
  const inside = all.find(({ bounds: b }) => p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height);
  if (inside) return inside;
  const near = screen.getDisplayNearestPoint(p);
  return all.find((d) => d.id === near.id) || all[0];
}

function targetDisplay() {
  const { displayId } = config.load();
  const all = displays();
  return all.find((d) => d.id === displayId) || all.find((d) => d.id === screen.getPrimaryDisplay().id) || all[0];
}

// Her window over to another screen (she's on her way there, screens.js). Set twice: going to a
// screen with another scale, Windows resizes the window once it lands there.
function moveOverlay(id) {
  if (!displays().some((d) => d.id === id)) return null;
  config.save({ displayId: id });
  fitOverlay();
  const { area } = overlayArea();
  overlay.setBounds(area);
  windowWatch?.refresh();
  rebuildTray();
  return area;
}

// Her window: the work area, or the whole screen while she rests on the taskbar (her legs hang
// over it), less its top row of pixels: a window on top covering the whole screen is a fullscreen
// app to Windows (animated wallpapers pause, notifications wait). `gap`: how much of her window is
// below the top of the taskbar (0, or its height).
function overlayArea() {
  const { workArea, bounds } = targetDisplay();
  const area = config.load().rest === 'taskbar' ? { ...bounds, y: bounds.y + 1, height: bounds.height - 1 } : workArea;
  return { area, gap: area.y + area.height - (workArea.y + workArea.height) };
}

function fitOverlay() {
  if (!overlay) return;
  const { area, gap } = overlayArea();
  overlay.setBounds(area);
  overlay.webContents.send('overlay:resize', { width: area.width, height: area.height, gap });
}

// The pointer reaches her click-through window through a mouse hook, and Windows drops a hook that
// doesn't answer in time without a word (waking from sleep, a locked screen, a stall): she can't be
// clicked anymore. Off then on puts in a new one; her place on top and her size are set again too.
function rearmOverlay() {
  if (!overlay || overlay.isDestroyed()) return;
  overlay.setIgnoreMouseEvents(false);
  overlay.setIgnoreMouseEvents(true, { forward: true });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  fitOverlay();
  sendCommand('rearmed'); // click-through again: she waits for the pointer to be on her
  console.log('[capri] mouse hook set up again');
}

// Back on top of everything, the taskbar included (it comes up over her when it's clicked). Twice:
// the taskbar can come up again a moment later, as its menus and previews open.
function raiseOverlay() {
  for (const wait of [0, 400]) {
    setTimeout(() => {
      if (!overlay || overlay.isDestroyed()) return;
      overlay.setAlwaysOnTop(true, 'screen-saver');
      overlay.moveTop();
    }, wait);
  }
}

function createOverlay() {
  overlay = new BrowserWindow({
    ...overlayArea().area,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    alwaysOnTop: true,
    type: process.platform === 'win32' ? 'toolbar' : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setIgnoreMouseEvents(true, { forward: true });
  overlay.loadURL('capri://app/src/renderer/index.html');
  // always shown: put away, she's still there as her biochip in the corner. Sized again first:
  // Windows keeps a new window inside the work area, and resting on the taskbar it covers it too.
  overlay.once('ready-to-show', () => {
    log('[capri] overlay ready-to-show');
    fitOverlay();
    overlay.show();
    overlay.moveTop();
    overlay.setAlwaysOnTop(true, 'screen-saver');
  });
  // Fallback: if ready-to-show didn't fire within 2.5s, force show
  setTimeout(() => {
    if (overlay && !overlay.isDestroyed() && !overlay.isVisible()) {
      log('[capri] fallback show triggered');
      fitOverlay();
      overlay.show();
      overlay.moveTop();
      overlay.setAlwaysOnTop(true, 'screen-saver');
    }
  }, 2500);
  overlay.webContents.on('did-fail-load', (_e, code, desc, url) => {
    log(`[capri] did-fail-load: ${code} ${desc} ${url}`);
  });
  overlay.webContents.on('render-process-gone', (_e, details) => {
    log('[capri] renderer gone:', details.reason);
    if (details.reason !== 'clean-exit' && details.reason !== 'killed') {
      setTimeout(() => {
        if (overlay && !overlay.isDestroyed()) {
          fitOverlay();
          overlay.loadURL('capri://app/src/renderer/index.html');
          log('[capri] overlay recovered and reloaded after crash');
        }
      }, 1000);
    }
  });
  app.on('child-process-gone', (_e, details) => {
    if (details.type === 'GPU') {
      log('[capri] GPU process gone:', details.reason);
    }
  });
  overlay.webContents.on('console-message', (e) => {
    const { level, message, lineNumber, sourceId } = e;
    log(`[renderer:${level}] ${message} (${String(sourceId).split('/').pop()}:${lineNumber})`);
  });
  if (DEV && process.env.CAPRI_DEVTOOLS) overlay.webContents.openDevTools({ mode: 'detach' });
}

function sendCommand(name, payload = {}) {
  overlay?.webContents.send('capri:command', { name, ...payload });
}

// Ctrl+Alt+C: she folds herself away into her biochip in the corner, or comes back out of it.
function toggleVisible(force) {
  const visible = typeof force === 'boolean' ? force : !config.load().visible;
  config.save({ visible });
  sendCommand('stow', { on: !visible });
  rebuildTray();
}

function playDemo() {
  clearTimeout(demoTimer);
  const steps = demoSteps(resolveLang(config.load().lang)); // in her language
  let i = 0;
  const next = () => {
    if (i >= steps.length) return;
    const [delay, evt] = steps[i++];
    demoTimer = setTimeout(() => {
      overlay?.webContents.send('claude:event', evt);
      next();
    }, delay);
  };
  next();
}

// During the demo, a little fake terminal for her to sit on and take over (window tracking is
// Windows only, so only there). Opened without stealing focus; closing it drops her off it.
let demoWin = null;
const DEMO_TERMINAL = `<body style="margin:0;background:#14101c;color:#8f8aa3;font:13px/1.7 Consolas,monospace;padding:14px 18px">
<div style="color:#36ff7a">PS C:\\night-city-api&gt; npm test -- gigs</div>
<div>&nbsp;&nbsp;GET /gigs</div><div style="color:#36ff7a">&nbsp;&nbsp;&nbsp;&nbsp;✓ returns 20 items per page</div>
<div style="color:#36ff7a">&nbsp;&nbsp;&nbsp;&nbsp;✓ paginates with a cursor</div><div style="color:#36ff7a">&nbsp;&nbsp;&nbsp;&nbsp;✓ rejects a bad cursor</div>
<div>&nbsp;&nbsp;6 passing (212ms)</div><div style="color:#36ff7a">PS C:\\night-city-api&gt; _</div></body>`;

function demoWindow(open) {
  demoWin?.destroy();
  demoWin = null;
  if (!open || process.platform !== 'win32') return false;
  const b = overlay.getBounds();
  demoWin = new BrowserWindow({
    x: Math.round(b.x + b.width * 0.5 - 310), y: Math.round(b.y + b.height * 0.42), width: 620, height: 300,
    show: false, alwaysOnTop: true, title: 'night-city-api — npm test', backgroundColor: '#14101c', autoHideMenuBar: true,
  });
  demoWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DEMO_TERMINAL)}`);
  demoWin.once('ready-to-show', () => demoWin?.showInactive());
  demoWin.on('closed', () => { demoWin = null; });
  return true;
}

// 'auto' -> the first system language Capri speaks, English otherwise.
function resolveLang(setting) {
  if (LANGS.includes(setting)) return setting;
  const preferred = [...app.getPreferredSystemLanguages(), app.getSystemLocale(), app.getLocale()];
  for (const tag of preferred) {
    const base = String(tag || '').toLowerCase().split(/[-_]/)[0];
    if (LANGS.includes(base)) return base;
  }
  return 'en';
}

// What the overlay gets: `lang` is the resolved one, `langSetting` what the user picked.
function rendererConfig() {
  const { apiKeys, ...cfg } = config.load(); // the keys stay here: the overlay only learns which ones are set
  return { ...cfg, keys: Object.keys(apiKeys || {}), assistant: activeAssistant().id, lang: resolveLang(cfg.lang), langSetting: cfg.lang, floorGap: overlayArea().gap };
}

function updateConfig(patch) {
  config.save(patch);
  if ('rest' in patch) {
    fitOverlay(); // the taskbar in her window or not
    windowWatch?.refresh();
  }
  if ('telegramBotToken' in patch) {
    telegramBot?.start();
  }
  const cfg = rendererConfig();
  overlay?.webContents.send('capri:config', cfg);
  rebuildTray();
  return cfg;
}

function rebuildTray() {
  if (!tray) return;
  const cfg = config.load();
  const hookState = activeHooks().status();
  const watched = activeAssistant();
  const t = Object.fromEntries(Object.entries(TRAY[resolveLang(cfg.lang)]).map(([key, value]) =>
    [key, typeof value === 'string' && watched.id !== 'claude' ? value.replaceAll('Claude Code', watched.name) : value]));

  const screens = displays();
  const current = targetDisplay().id;
  // how close she is to you (bond.js): STAGES there, 1000 xp is 100 %
  const xp = cfg.bond?.xp || 0;
  const stage = [0, 100, 300, 550, 850].filter((at) => xp >= at).length - 1;
  // the reminders she keeps (reminders.js), soonest first
  const reminders = [...(cfg.reminders || [])].sort((a, b) => a.at - b.at);
  const when = (at) => {
    const d = new Date(at);
    const sameDay = d.toDateString() === new Date().toDateString();
    return new Intl.DateTimeFormat(resolveLang(cfg.lang), sameDay ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(d);
  };
  const cancelReminder = (id) => updateConfig({ reminders: (config.load().reminders || []).filter((r) => r.id !== id) });

  const isRu = resolveLang(cfg.lang) === 'ru';
  const curTtsVolPct = Math.round((cfg.ttsVolume ?? cfg.volume ?? 0.7) * 100);
  const curUiVolPct = Math.round((cfg.volume ?? 0.7) * 100);
  const voiceBadge = voiceStatus.ready
    ? (isRu ? `✅ Микрофон: ${voiceStatus.device || 'готов'}` : `✅ Mic: ${voiceStatus.device || 'ready'}`)
    : (isRu ? `⚠️ Голос: ${voiceStatus.error || 'не запущен'}` : `⚠️ Voice: ${voiceStatus.error || 'offline'}`);

  const audioSubmenu = [
    { label: voiceBadge.slice(0, 60), enabled: false },
    { type: 'separator' },
    {
      label: isRu ? '🎙️ Микрофон (кого слушать)' : '🎙️ Microphone (Input)',
      submenu: [
        {
          label: isRu ? 'По умолчанию (система)' : 'System Default',
          type: 'radio',
          checked: !cfg.micDevice,
          click: () => setAudioDevice('mic', ''),
        },
        ...(audioMics.length ? [{ type: 'separator' }] : []),
        ...audioMics.map((m) => ({
          label: m.name.slice(0, 56),
          type: 'radio',
          checked: cfg.micDevice === m.name,
          click: () => setAudioDevice('mic', m.name),
        })),
      ],
    },
    {
      label: isRu ? '🔊 Куда говорить (вывод Капри)' : '🔊 Output Device (Speak Into)',
      submenu: [
        {
          label: isRu ? 'По умолчанию (система)' : 'System Default',
          type: 'radio',
          checked: !cfg.ttsOutputDevice,
          click: () => setAudioDevice('output', ''),
        },
        ...(audioOutputs.length ? [{ type: 'separator' }] : []),
        ...audioOutputs.map((o) => ({
          label: o.label.slice(0, 56),
          type: 'radio',
          checked: cfg.ttsOutputDevice === o.label,
          click: () => setAudioDevice('output', o.label),
        })),
      ],
    },
    {
      label: isRu ? '🎧 Звук ПК / Discord (loopback)' : '🎧 PC / Discord Loopback',
      submenu: [
        {
          label: isRu ? 'По умолчанию (текущий вывод)' : 'System Default Output',
          type: 'radio',
          checked: !cfg.loopbackDevice,
          click: () => setAudioDevice('loopback', ''),
        },
        ...(audioLoopbacks.length ? [{ type: 'separator' }] : []),
        ...audioLoopbacks.map((l) => ({
          label: l.name.slice(0, 56),
          type: 'radio',
          checked: cfg.loopbackDevice === l.name,
          click: () => setAudioDevice('loopback', l.name),
        })),
      ],
    },
    { type: 'separator' },
    {
      label: isRu ? '🎧 Слышать ПК / Discord' : '🎧 Hear PC / Discord',
      type: 'checkbox',
      accelerator: 'Ctrl+Alt+L',
      checked: Boolean(cfg.hearPc),
      click: (item) => toggleHearPc(item.checked),
    },
    {
      label: isRu ? '⚡ Разрешить команды из ПК / Discord' : '⚡ Allow PC / Discord commands',
      type: 'checkbox',
      checked: Boolean(cfg.hearPcCommands),
      enabled: Boolean(cfg.hearPc),
      click: (item) => {
        updateConfig({ hearPcCommands: item.checked });
        sendCommand('reactHearPcCommands', { on: item.checked });
      },
    },
    { type: 'separator' },
    {
      label: isRu ? `🗣️ Громкость голоса Капри (${cfg.muted ? '0%' : `${curTtsVolPct}%`})` : `🗣️ Capri Voice Volume (${cfg.muted ? '0%' : `${curTtsVolPct}%`})`,
      slider: {
        min: 0, max: 100, step: 1, value: cfg.muted ? 0 : curTtsVolPct, unit: '%',
        onChange: (val) => updateConfig({ ttsVolume: Math.max(0, Math.min(1, Number(val) / 100)), muted: Number(val) <= 0 }),
      },
      submenu: [1.0, 0.85, 0.7, 0.5, 0.35, 0.2, 0.1, 0].map((v) => ({
        label: v === 0 ? (isRu ? '0% (Выкл)' : '0% (Off)') : `${Math.round(v * 100)}%`,
        type: 'radio',
        checked: v === 0 ? Boolean(cfg.muted || (cfg.ttsVolume ?? 0.7) <= 0.01) : (!cfg.muted && Math.abs((cfg.ttsVolume ?? cfg.volume ?? 0.7) - v) < 0.06),
        click: () => updateConfig({ ttsVolume: v, muted: v === 0 ? cfg.muted : false }),
      })),
    },
    {
      label: isRu ? `🔔 Громкость эффектов UI (${curUiVolPct}%)` : `🔔 UI Sound Effects (${curUiVolPct}%)`,
      slider: {
        min: 0, max: 100, step: 1, value: curUiVolPct, unit: '%',
        onChange: (val) => updateConfig({ volume: Math.max(0, Math.min(1, Number(val) / 100)) }),
      },
      submenu: [1.0, 0.75, 0.5, 0.25, 0.1, 0].map((v) => ({
        label: v === 0 ? (isRu ? '0% (Выкл)' : '0% (Off)') : `${Math.round(v * 100)}%`,
        type: 'radio',
        checked: Math.abs((cfg.volume ?? 0.7) - v) < 0.06,
        click: () => updateConfig({ volume: v }),
      })),
    },
    { label: `🔇 ${t.mute}`, type: 'checkbox', checked: cfg.muted, click: (item) => updateConfig({ muted: item.checked }) },
    { type: 'separator' },
    {
      label: isRu
        ? `🌐 Язык ответов (${(cfg.replyLang || 'en').toUpperCase()})`
        : `🌐 Reply Language (${(cfg.replyLang || 'en').toUpperCase()})`,
      submenu: [
        ['en', '🇬🇧 English'],
        ['ru', '🇷🇺 Русский'],
        ['auto', isRu ? '🔄 Авто (как пишешь / говоришь)' : '🔄 Auto (match user language)'],
        ['fr', '🇫🇷 Français'],
        ['es', '🇪🇸 Español'],
        ['pt', '🇧🇷 Português'],
      ].map(([code, label]) => ({
        label,
        type: 'radio',
        checked: (cfg.replyLang || 'en') === code,
        click: () => updateConfig({ replyLang: code }),
      })),
    },
    {
      label: isRu
        ? (cfg.fishApiKey ? '🔑 Fish Audio API ключ (задан)…' : '🔑 Fish Audio API ключ…')
        : (cfg.fishApiKey ? '🔑 Fish Audio API key (set)…' : '🔑 Fish Audio API key…'),
      click: () => sendCommand('setupFishKey'),
    },
    { label: isRu ? '🔊 Тест голоса' : '🔊 Test Voice', click: () => sendCommand('testVoice') },
    { label: isRu ? '🔄 Обновить список устройств' : '🔄 Refresh Audio Devices', click: () => refreshAudioDevices() },
    { label: isRu ? '🛠️ Установить / починить голос' : '🛠️ Install / Repair Voice Engine', click: () => installVoiceDeps() },
    {
      label: t.soundsDir,
      click: () => {
        fs.mkdirSync(userSoundsDir(), { recursive: true });
        shell.openPath(userSoundsDir());
      },
    },
  ];

  const template = [
    { label: `Capri · ${Math.min(100, Math.floor(xp / 10))}% ${t.stages[stage]}`, enabled: false },
    { type: 'separator' },
    { label: `💬 ${t.talk}`, click: () => sendCommand('chat') },
    { label: `👁️ ${t.lookNow}`, click: () => sendCommand('look') },
    { label: isRu ? '🎧 Аудио и голос' : '🎧 Audio & Voice', submenu: audioSubmenu },
    {
      label: isRu ? '🎮 Фокус-мод (тихий / игровой)' : '🎮 Focus Mode (Gaming / Silent)',
      type: 'checkbox',
      checked: Boolean(cfg.focusMode),
      click: (item) => updateConfig({ focusMode: item.checked }),
    },
    {
      label: `🤖 ${t.chatModel}`,
      submenu: [
        { label: t.aiSetup, click: () => sendCommand('setupChat') },
        { type: 'separator' },
        ...Object.entries(llm.PROVIDERS).map(([provider, p]) => ({
          label: p.label, type: 'radio', checked: cfg.provider === provider, click: () => pickProvider(provider),
        })),
        { type: 'separator' },
        ...(chatModels?.length
          ? chatModels.map((name) => ({
            label: cloud.free.includes(name) ? `${name} · ${t.cloudFree}` : name,
            type: 'radio', checked: name === pickModel(cfg), click: () => updateConfig({ chatModel: name }),
          }))
          : [{ label: (chatError || t.noOllama).slice(0, 80), enabled: false }]),
        ...(cfg.provider === 'ollama' && chatModels ? [
          ...cloud.free.filter((name) => !chatModels.includes(name)).map((name) => ({
            label: `${name} · ${t.cloudFree}`, type: 'radio', checked: false, click: () => fetchModel(name).catch(() => rebuildTray()),
          })),
          ...(cloud.account?.signin ? [{ label: t.cloudSignin, click: signInToOllama }] : []),
        ] : []),
        { type: 'separator' },
        { label: t.forget, click: forgetChats },
        { label: t.apiKey, click: () => sendCommand('setupKey') },
      ],
    },
    {
      label: isRu ? '💬 Discord-бот (текст + войс)...' : '💬 Discord Bot (Text + Voice)...',
          click: () => {
            const freshCfg = config.load(true);
            const st = discordBot?.getStatus?.() || {};
            const botState = !freshCfg.discordBotToken
              ? 'Не задан (впиши discordBotToken в config.json)'
              : st.ready
                ? `Онлайн (${st.botUser})${st.inVoice ? ` · В войсе: ${st.voiceChannel}` : ''}`
                : (st.lastError ? `Ошибка: ${st.lastError}` : 'Подключение...');
            dialog.showMessageBox(overlay, {
              type: 'info',
              title: 'Discord-бот Капри (текст + войс)',
              message: 'Капри может жить на твоём Discord-сервере, отвечать в чате и заходить в голосовой канал!\n\n' +
                'Commands: !join (join VC), !leave, !screen, !status, !lock, !mute, !vol <0-100>, !sleep <min>, !cancel, !say <text>, !contact <alias> @user, or mention @Capri.\n\n' +
                `Статус: ${botState}\n` +
                `ID владельца: ${freshCfg.discordOwnerId || 'Автопривязка при первом !start или ЛС'}\n\n` +
                'Настройка:\n' +
                '1. Создай бота на discord.com/developers/applications → Bot → включи «Message Content Intent» и «Server Members Intent».\n' +
                '2. Скопируй токен и впиши в config.json в поле "discordBotToken": "ТВОЙ_ТОКЕН".\n' +
                '3. Пригласи бота на сервер (OAuth2 → URL Generator → bot + права Send Messages, Attach Files, Connect, Speak) и нажми «Переподключить бота».',
              buttons: ['Открыть папку с конфигом', 'Переподключить бота', 'ОК'],
              defaultId: 2,
            }).then((res) => {
              if (res.response === 0) shell.openPath(app.getPath('userData'));
          else if (res.response === 1) {
            config.load(true);
            discordBot?.restart();
          }
        });
      },
    },
    {
      label: isRu ? '🎭 Поведение и характер' : '🎭 Behavior & Personality',
      submenu: [
        { label: t.custom, click: () => sendCommand('customize') },
        {
          label: t.reminders,
          submenu: reminders.length
            ? reminders.map((r) => ({
              label: `${when(r.at)} · ${(r.text || '…').slice(0, 50)}`,
              submenu: [{ label: t.cancelReminder, click: () => cancelReminder(r.id) }],
            }))
            : [{ label: t.noReminders, enabled: false }],
        },
        {
          label: isRu ? '💬 Болтовня в АФК (Idle Barks)' : '💬 Idle Barks',
          submenu: [
            { label: isRu ? 'Обычная (20–30 мин)' : 'Normal (20–30 min)', type: 'radio', checked: cfg.idleBarks === 'normal' || !cfg.idleBarks, click: () => updateConfig({ idleBarks: 'normal' }) },
            { label: isRu ? 'Редкая (45–60 мин)' : 'Rare (45–60 min)', type: 'radio', checked: cfg.idleBarks === 'rare', click: () => updateConfig({ idleBarks: 'rare' }) },
            { label: isRu ? 'Выключена' : 'Off', type: 'radio', checked: cfg.idleBarks === 'off', click: () => updateConfig({ idleBarks: 'off' }) },
          ],
        },
        { type: 'separator' },
        { label: t.wander, type: 'checkbox', checked: cfg.wander, click: (item) => updateConfig({ wander: item.checked }) },
        { label: t.possess, type: 'checkbox', checked: cfg.possess, click: (item) => updateConfig({ possess: item.checked }) },
        { label: t.pcReact, type: 'checkbox', checked: cfg.pcReact !== false, click: (item) => updateConfig({ pcReact: item.checked }) },
        { label: t.breaks, type: 'checkbox', checked: cfg.breaks !== false, click: (item) => updateConfig({ breaks: item.checked }) },
        {
          label: t.lookAuto, type: 'checkbox', checked: Boolean(cfg.watchScreen),
          click: (item) => {
            sendCommand('watchScreen', { on: item.checked });
            rebuildTray();
          },
        },
        { type: 'separator' },
        { label: t.jealous, type: 'checkbox', checked: cfg.jealous !== false, click: (item) => updateConfig({ jealous: item.checked }) },
        {
          label: t.closePages, type: 'checkbox', checked: cfg.closePages !== false, enabled: cfg.jealous !== false,
          click: (item) => updateConfig({ closePages: item.checked }),
        },
      ],
    },
    {
      label: isRu ? '🎨 Внешний вид и система' : '🎨 Appearance & System',
      submenu: [
        {
          label: `${t.size} (${Math.round((cfg.scale || 0.6) * 100)}%)`,
          slider: {
            min: 35, max: 100, step: 1, value: Math.round((cfg.scale || 0.6) * 100), unit: '%',
            onChange: (val) => updateConfig({ scale: Math.max(0.35, Math.min(1, Number(val) / 100)) }),
          },
          submenu: [
            [`35%`, 0.35], [`45% (${t.small})`, 0.45], [`55%`, 0.55],
            [`60% (${t.medium})`, 0.6], [`70%`, 0.7], [`80% (${t.large})`, 0.8],
            [`90%`, 0.9], [`100%`, 1.0],
          ].map(([label, scale]) => ({
            label, type: 'radio', checked: Math.abs((cfg.scale || 0.6) - scale) < 0.04, click: () => updateConfig({ scale }),
          })),
        },
        ...(screens.length > 1 ? [{
          label: t.screen,
          submenu: [
            ...screens.map((d, i) => ({
              label: `${i + 1} — ${d.size.width}×${d.size.height}`,
              type: 'radio',
              checked: d.id === current,
              click: () => d.id !== current && sendCommand('goScreen', { id: d.id }),
            })),
            { type: 'separator' },
            { label: t.follow, type: 'checkbox', checked: cfg.follow !== false, click: (item) => updateConfig({ follow: item.checked }) },
          ],
        }] : []),
        {
          label: t.rest,
          submenu: [['corner', t.restCorner], ['taskbar', t.restTaskbar]].map(([rest, label]) => ({
            label, type: 'radio', checked: cfg.rest === rest, click: () => updateConfig({ rest }),
          })),
        },
        {
          label: t.theme,
          submenu: [['nightcity', 'Night City'], ['classic', t.themeClassic]].map(([theme, label]) => ({
            label, type: 'radio', checked: cfg.theme === theme, click: () => updateConfig({ theme }),
          })),
        },
        {
          label: t.motion,
          submenu: [['auto', t.motionAuto], ['full', t.motionFull], ['reduced', t.motionReduced]].map(([motion, label]) => ({
            label, type: 'radio', checked: cfg.motion === motion, click: () => updateConfig({ motion, motionAsked: true }),
          })),
        },
        {
          label: t.display,
          submenu: [['auto', t.displayAuto], ['gl', t.displayGl], ['software', t.displaySoftware]].map(([render, label]) => ({
            label, type: 'radio', checked: cfg.render === render,
            click: () => {
              if (cfg.render === render) return;
              config.save({ render });
              app.relaunch();
              app.exit(0);
            },
          })),
        },
        {
          label: t.lang,
          submenu: [[t.auto, 'auto'], ...LANGS.map((lang) => [TRAY[lang].name, lang])].map(([label, lang]) => ({
            label, type: 'radio', checked: cfg.lang === lang, click: () => updateConfig({ lang }),
          })),
        },
        { type: 'separator' },
        {
          label: t.startup,
          type: 'checkbox',
          checked: app.getLoginItemSettings(loginItemOptions()).openAtLogin,
          click: (item) => app.setLoginItemSettings({ ...loginItemOptions(), openAtLogin: item.checked }),
        },
      ],
    },
    { type: 'separator' },
    { label: cfg.visible ? t.hide : t.show, accelerator: 'Ctrl+Alt+C', click: () => toggleVisible() },
    { label: t.quit, click: () => app.quit() },
  ];

  // Build action registry for custom Cyberpunk HUD context menu
  const nextMap = new Map();
  let seq = 0;
  const toCyberModel = (items) => items.map((item) => {
    if (item.type === 'separator') return { type: 'separator' };
    const id = `m_${seq++}`;
    if (item.slider) {
      nextMap.set(id, (val) => item.slider.onChange(val));
      return {
        id,
        type: 'slider',
        label: String(item.label || '').replace(/\s*\(\d+%\)$/, ''),
        min: item.slider.min,
        max: item.slider.max,
        step: item.slider.step || 1,
        value: item.slider.value,
        unit: item.slider.unit || '%',
      };
    }
    if (item.click) {
      nextMap.set(id, (val) => item.click({ checked: typeof val === 'boolean' ? val : !item.checked }));
    }
    const node = {
      id,
      type: item.submenu ? 'submenu' : (item.type || 'item'),
      label: item.label || '',
      enabled: item.enabled !== false,
      checked: Boolean(item.checked),
      accelerator: item.accelerator || '',
    };
    if (item.submenu) node.submenu = toCyberModel(item.submenu);
    return node;
  });
  lastCyberMenuModel = toCyberModel(template);
  menuActionMap = nextMap;

  // Escape '&' -> '&&' for native Windows tray menu and strip custom 'slider' prop
  const toNativeTemplate = (items) => items.map((item) => {
    if (item.type === 'separator') return { type: 'separator' };
    const out = { ...item };
    delete out.slider;
    if (typeof out.label === 'string') out.label = out.label.replace(/&/g, '&&');
    if (out.submenu) out.submenu = toNativeTemplate(out.submenu);
    return out;
  });
  const menu = Menu.buildFromTemplate(toNativeTemplate(template));
  tray.setContextMenu(menu);
  trayMenu = menu;
}

let lastCyberMenuModel = [];

// Run from a clone (`npm start`), electron.exe alone would open the default Electron app at login:
// it needs the project folder as argument.
function loginItemOptions() {
  return app.isPackaged ? {} : { path: process.execPath, args: [ROOT] };
}

// From the tray, she says how it went; from her welcome panel (quiet), the panel does.
function runHooks(action, { quiet = false } = {}) {
  let outcome;
  try {
    const result = action === 'install' ? activeHooks().install() : activeHooks().uninstall();
    outcome = { action, ok: true, file: result.file };
  } catch (err) {
    outcome = { action, ok: false, error: err.message };
  }
  if (!quiet) sendCommand('hooks', outcome);
  rebuildTray();
  return outcome;
}

const isGeminiName = (m) => typeof m === 'string' && (m.startsWith('models/') || m.includes('gemini'));

// The model she talks with: the one picked in her menu if it's still installed, else the first one
// on this PC (a cloud model only once you pick it).
function pickModel(cfg = config.load()) {
  if (cfg.provider === 'ollama') {
    if (chatModels?.length) {
      if (cfg.chatModel && !isGeminiName(cfg.chatModel) && chatModels.includes(cfg.chatModel)) return cfg.chatModel;
      const m7b = chatModels.find((m) => /7b/i.test(m) && !ollama.isCloud(m));
      if (m7b) return m7b;
      const local = chatModels.find((m) => !ollama.isCloud(m) && !isGeminiName(m));
      if (local) return local;
      const anyOllama = chatModels.find((m) => !isGeminiName(m));
      if (anyOllama) return anyOllama;
    }
    if (cfg.chatModel && !isGeminiName(cfg.chatModel)) return cfg.chatModel;
    return 'qwen2.5:7b';
  }
  if (cfg.provider === 'gemini') {
    if (chatModels?.length) {
      if (cfg.chatModel && isGeminiName(cfg.chatModel) && chatModels.includes(cfg.chatModel)) return cfg.chatModel;
      const firstGemini = chatModels.find((m) => isGeminiName(m));
      if (firstGemini) return firstGemini;
    }
    if (cfg.chatModel && isGeminiName(cfg.chatModel)) return cfg.chatModel;
    return 'models/gemini-2.5-flash';
  }
  if (chatModels?.length) {
    if (chatModels.includes(cfg.chatModel)) return cfg.chatModel;
    return chatModels[0];
  }
  return cfg.chatModel || null;
}

let ollamaStarting = null;
async function ensureOllamaHealthy() {
  if (await ollama.ping(1500)) return true;
  if (!ollamaStarting) {
    log('[ollama:watchdog] Ollama server not responding, reviving...');
    ollamaStarting = setup.startOllama()
      .then((r) => {
        log('[ollama:watchdog] revive result:', r?.ok ? 'OK' : (r?.error || 'failed'));
        return Boolean(r?.ok);
      })
      .catch(() => false)
      .finally(() => { ollamaStarting = null; });
  }
  return ollamaStarting;
}

async function refreshModels() {
  const cfg = config.load();
  chatError = null;
  chatErrorCode = null;
  chatModels = null; // Clear immediately so previous provider models never leak
  if (cfg.provider === 'ollama') {
    await ensureOllamaHealthy().catch(() => false);
  }
  try {
    const list = await llm.models(cfg.provider, llmConfig(cfg));
    if (list?.length) {
      chatModels = list;
    }
  } catch (err) {
    chatError = err.message;
    chatErrorCode = err.code || null;
    log('[capri:models] refreshModels failed:', err.message);
  }
  // Never overwrite the user's saved chatModel if Ollama just failed to report tags!
  if (cfg.provider === 'ollama' && (!chatModels || !chatModels.length)) {
    const fallbackList = ['qwen2.5:7b', 'qwen2.5:3b'];
    if (cfg.chatModel && !isGeminiName(cfg.chatModel) && !fallbackList.includes(cfg.chatModel)) {
      fallbackList.unshift(cfg.chatModel);
    }
    chatModels = fallbackList;
  }
  const activeModel = pickModel(cfg);
  if (activeModel && !cfg.chatModel) {
    updateConfig({ chatModel: activeModel });
  } else {
    rebuildTray();
  }
  if (cfg.provider === 'ollama' && chatModels) refreshCloud(); // in the background: it asks ollama.com
  return chatModels;
}

// Whether you're signed in to Ollama, and its free cloud models if so. Once a minute at most.
let cloudCheck = null; // the look under way
function refreshCloud(force = false) {
  if (!force && Date.now() - cloud.at < 60000) return cloudCheck || Promise.resolve(cloud);
  const at = Date.now();
  cloud.at = at;
  cloudCheck = (async () => {
    const account = await ollama.account();
    const free = account?.name ? await ollama.freeModels() : [];
    cloud = { at, account, free };
    rebuildTray();
    return cloud;
  })().finally(() => { cloudCheck = null; });
  return cloudCheck;
}

// A model fetched with Ollama (a cloud one is only a small file), then her chat on it.
async function fetchModel(name, onProgress, signal) {
  await setup.pullModel(name, onProgress, signal);
  updateConfig({ provider: 'ollama' });
  await refreshModels();
  const model = chatModels?.find((m) => m === name || m.startsWith(`${name}:`));
  if (model) updateConfig({ chatModel: model });
  return model;
}

// The page that links this PC to your Ollama account, then a look every few seconds until you're in.
async function signInToOllama() {
  if (!cloud.account?.signin) return;
  shell.openExternal(cloud.account.signin);
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    if ((await refreshCloud(true)).account?.name) return;
  }
}

// Her answer from the model picked, or from the next one when that one can't: too busy twice in a row
// (Gemini's "high demand", an Ollama cloud model out of free use), not served anymore (an older model
// closed to new keys), or signed out of Ollama. A model on this PC first. The model that answered is
// kept for next time.
async function chatWithFallback(cfg, messages, send, signal, streamed) {
  if (!chatModels?.length) {
    await refreshModels().catch(() => { });
  }
  let model = pickModel(cfg) || cfg.chatModel || 'models/gemini-2.5-flash';
  const tried = new Set();
  let busy = 0;
  let connectionRetries = 0;

  for (; ;) {
    try {
      const text = await llm.chat(cfg.provider, llmConfig(cfg), { model, messages }, send, signal);
      if (model && model !== pickModel(cfg)) updateConfig({ chatModel: model });
      return text;
    } catch (err) {
      if (signal.aborted || streamed()) throw err;

      // Handle network / disconnect / VPN switch errors: auto-reconnect and retry
      const isNetworkError = /fetch failed|socket|network|ECONNRESET|ETIMEDOUT|ENOTFOUND|UND_ERR_CONNECT_TIMEOUT|offline|timeout/i.test(err.message) || err.code === 'network';
      if (isNetworkError && connectionRetries < 2) {
        connectionRetries++;
        log(`[capri:llm] Network connection error (${err.message}), reconnecting in 1.5s (attempt ${connectionRetries}/2)...`);
        await new Promise((r) => setTimeout(r, 1500));
        await refreshModels().catch(() => { });
        model = pickModel(cfg) || cfg.chatModel || 'models/gemini-2.5-flash';
        continue;
      }

      // If cloud provider is blocked/offline (e.g. Gemini in Russia without VPN), fall back to local Ollama qwen2.5:3b!
      if (isNetworkError && cfg.provider !== 'ollama') {
        log(`[capri:llm] Cloud provider ${cfg.provider} unreachable (${err.message}). Seamlessly switching to local Ollama (qwen2.5:3b)...`);
        try {
          const localText = await llm.chat('ollama', llmConfig({ ...cfg, provider: 'ollama' }), { model: 'qwen2.5:3b', messages }, send, signal);
          return localText;
        } catch (ollamaErr) {
          log(`[capri:llm] Local Ollama fallback failed: ${ollamaErr.message}`);
        }
      }

      if (err.code === 'busy' && busy++ === 0) {
        await new Promise((r) => setTimeout(r, 1500)); // usually gone a moment later
        continue;
      }

      if (!['busy', 'gone', 'signin'].includes(err.code) && !isNetworkError) throw err;

      tried.add(model);
      const next = chatModels?.find((m) => !tried.has(m) && !ollama.isCloud(m)) || chatModels?.find((m) => !tried.has(m));
      if (!next || tried.size >= 3) throw err;
      model = next;
      busy = 0;
    }
  }
}

// She looks at your screen (look.js): a picture of the screen she's on, kept here in memory a moment
// for her AI to look at, never written anywhere. 1280 px wide at most: enough to read, light to send.
const snaps = new Map(); // id -> the picture, base64 JPEG
async function snapScreen() {
  const d = targetDisplay();
  const k = d.scaleFactor || 1;
  const fit = Math.min(1, 1280 / (d.bounds.width * k));
  const size = { width: Math.round(d.bounds.width * k * fit), height: Math.round(d.bounds.height * k * fit) };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const src = sources.find((s) => s.display_id === String(d.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('no picture of the screen');
  return src.thumbnail.toJPEG(72).toString('base64');
}

async function snapCursor() {
  const cursor = screen.getCursorScreenPoint();
  const d = screen.getDisplayNearestPoint(cursor);
  const k = d.scaleFactor || 1;
  const fullW = Math.round(d.bounds.width * k);
  const fullH = Math.round(d.bounds.height * k);
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: fullW, height: fullH } });
  const src = sources.find((s) => s.display_id === String(d.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('no picture of the screen');
  const BOX = Math.round(500 * k);
  const relX = Math.round((cursor.x - d.bounds.x) * k);
  const relY = Math.round((cursor.y - d.bounds.y) * k);
  const cropX = Math.max(0, Math.min(fullW - BOX, relX - Math.round(BOX / 2)));
  const cropY = Math.max(0, Math.min(fullH - BOX, relY - Math.round(BOX / 2)));
  const cropW = Math.min(BOX, fullW - cropX);
  const cropH = Math.min(BOX, fullH - cropY);
  const cropped = src.thumbnail.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
  return {
    image: cropped.toJPEG(85).toString('base64'),
    cursor: { x: cursor.x, y: cursor.y },
  };
}

// What her AI says about that picture, as her (`persona`), asked `prompt`. With a code when it can't:
// 'noai' (nothing to ask), 'novision' (that model can't look at pictures).
async function sayAboutSnap({ id, persona, prompt, history = [] }) {
  const image = snaps.get(id);
  snaps.delete(id);
  if (!image) return { ok: false, error: 'the picture is gone' };
  const cfg = config.load();
  if (!chatModels?.length) await refreshModels();
  const model = pickModel(cfg);
  if (!model) return { ok: false, code: 'noai' };
  if (cfg.provider === 'claude') return { ok: false, code: 'novision', model: 'Claude Code' };
  if (cfg.provider === 'ollama' && !(await ollama.canSee(model))) return { ok: false, code: 'novision', model };
  const user = cfg.provider === 'ollama'
    ? { role: 'user', content: prompt, images: [image] }
    : { role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } }] };
  // asked in her chat: the conversation so far comes before it (text only)
  const before = (Array.isArray(history) ? history : []).filter((m) => typeof m?.content === 'string' && ['user', 'assistant'].includes(m.role));
  const messages = [{ role: 'system', content: persona }, ...before, user];
  for (let attempt = 0; ; attempt++) {
    try {
      const text = await llm.chat(cfg.provider, llmConfig(cfg), { model, messages }, () => { }, AbortSignal.timeout(120000));
      return { ok: true, text, model };
    } catch (err) {
      if (err.code === 'busy' && attempt === 0) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      const novision = /image|vision|multimodal|modalit|image_url|content.*(part|type)/i.test(err.message);
      return { ok: false, error: err.message, code: novision ? 'novision' : err.code || null, model };
    }
  }
}

async function pickProvider(provider) {
  chatModels = null;
  const cfg = config.load();
  let rememberedModel = cfg.providerModels?.[provider];
  if (!rememberedModel) {
    if (provider === 'ollama') rememberedModel = 'qwen2.5:7b';
    else if (provider === 'gemini') rememberedModel = 'models/gemini-2.5-flash';
  }
  updateConfig({ provider, ...(rememberedModel && { chatModel: rememberedModel }) });
  await refreshModels();
  if (chatErrorCode) sendCommand('setupKey'); // it needs a key or an address: she asks for it
}

// What llm.js gets: the config with its keys opened (they're kept encrypted, setup.js)
function llmConfig(cfg = config.load()) {
  return { ...cfg, apiKeys: setup.openKeys(cfg.apiKeys) };
}

async function pickClaudeFolder() {
  const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openDirectory'], defaultPath: config.load().claudeCwd || app.getPath('home') });
  if (canceled || !filePaths[0]) return;
  llm.resetClaude(); // a new folder, a new Claude Code conversation (hers goes on)
  saveMemory({ claude: null });
  updateConfig({ claudeCwd: filePaths[0] });
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(ROOT, 'assets', 'icons', 'tray.png'));
  tray = new Tray(icon);
  tray.setToolTip('Capri');
  tray.on('click', () => sendCommand('status'));
  rebuildTray();
}

function registerIpc() {
  ipcMain.on('overlay:interactive', (_e, on) => {
    overlay?.setIgnoreMouseEvents(!on, { forward: true });
  });
  ipcMain.on('overlay:rearm', () => rearmOverlay()); // the pointer moved over her and she never heard of it
  ipcMain.handle('overlay:cursor', () => {
    const p = screen.getCursorScreenPoint();
    const b = overlay.getBounds();
    const inside = p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height;
    return { x: p.x - b.x, y: p.y - b.y, inside, display: displayAt(p).id };
  });
  // your screens (their bounds), the one she's on, and where her window is
  ipcMain.handle('screens:list', () => {
    const o = overlay.getBounds();
    return {
      current: targetDisplay().id,
      origin: { x: o.x, y: o.y },
      list: displays().map(({ id, bounds: b }) => ({ id, x: b.x, y: b.y, w: b.width, h: b.height })),
    };
  });
  ipcMain.handle('screens:move', async (_e, id) => {
    const area = moveOverlay(id);
    if (!area) return null;
    await new Promise((r) => setTimeout(r, 60));
    overlay.setBounds(area); // again, once Windows has settled it on its new screen
    const o = overlay.getBounds();
    return { origin: { x: o.x, y: o.y }, width: o.width, height: o.height, gap: overlayArea().gap };
  });
  ipcMain.handle('config:get', () => rendererConfig());
  ipcMain.handle('hooks:status', () => activeHooks().status());
  ipcMain.handle('config:set', (_e, patch) => updateConfig(patch));
  ipcMain.handle('demo:window', (_e, open) => demoWindow(open));
  // right-clicking her: the same menu as the tray icon (which Windows often hides behind the ^ by the clock)
  ipcMain.on('menu:open', () => trayMenu?.popup({ window: overlay }));
  // her welcome panel's buttons
  ipcMain.handle('hooks:install', () => runHooks('install', { quiet: true }));
  ipcMain.handle('claude:found', () => fs.existsSync(path.dirname(activeHooks().status().file))); // Claude Code keeps its settings there
  ipcMain.on('claude:help', () => shell.openExternal(activeAssistant().help));
  ipcMain.handle('windows:get', () => lastWindows);
  ipcMain.handle('windows:closePage', (_e, { id, key }) => windowWatch?.close(id, key) ?? 'gone');
  // talking to her (chat.js): is Ollama there, with a model to talk with
  ipcMain.handle('chat:status', async () => {
    const cfg = config.load(true); // keys may have been edited by hand
    const { provider } = cfg;
    if (!chatModels?.length) {
      await refreshModels().catch(() => { });
    }
    const hasKey = Boolean(cfg.apiKeys?.[provider] || (llm.PROVIDERS[provider]?.env && process.env[llm.PROVIDERS[provider].env]));
    const model = pickModel(cfg) || cfg.chatModel;
    if (!chatModels?.length && !hasKey && provider !== 'ollama' && provider !== 'claude') {
      return { ok: false, error: chatError || 'offline', code: chatErrorCode, provider };
    }
    if (!model && !chatModels?.length) {
      return { ok: false, error: 'nomodel', provider };
    }
    // Do NOT eagerly warm Ollama on chat:status — accidentally opening & closing chat must use 0% GPU!
    const local = llm.isLocal(provider, cfg, model);
    return { ok: true, provider, model, agent: provider === 'claude', local, warmup: provider === 'ollama' && local };
  });
  // her answer, streamed to the overlay piece by piece as `chat:delta`
  ipcMain.handle('chat:send', async (_e, { id, messages }) => {
    const reqId = id || Date.now();
    // Single-flight GPU guard: abort any previous in-flight generation so requests never pile up on VRAM
    for (const [oldId, oldAbort] of chats.entries()) {
      try { oldAbort.abort(); } catch { }
      chats.delete(oldId);
    }
    const lastUserMsg = messages?.filter((m) => m.role === 'user')?.slice(-1)?.[0]?.content || '';
    if (lastUserMsg) log('[chat:prompt]', lastUserMsg);
    const abort = new AbortController();
    chats.set(reqId, abort);
    try {
      const cfg = config.load();
      if (cfg.provider === 'ollama') {
        await ensureOllamaHealthy();
        if (abort.signal.aborted) return { ok: false, error: 'stopped' };
      }
      let streamed = false;
      const send = (text) => {
        if (abort.signal.aborted) return;
        streamed = true;
        overlay?.webContents.send('chat:delta', { id: reqId, text });
      };
      const text = await chatWithFallback(cfg, messages, send, abort.signal, () => streamed);
      if (text) log('[chat:reply]', text);
      if (cfg.provider === 'claude') saveMemory({ claude: llm.claudeMemory() });
      return { ok: true, text };
    } catch (err) {
      return { ok: false, error: abort.signal.aborted ? 'stopped' : err.message, code: err.code || null };
    } finally {
      if (chats.get(reqId) === abort) chats.delete(reqId);
    }
  });
  ipcMain.on('chat:stop', (_e, id) => {
    if (!id || id === 'all') {
      for (const [k, ac] of chats.entries()) {
        try { ac.abort(); } catch { }
        chats.delete(k);
      }
      return;
    }
    const ac = chats.get(id);
    if (ac) {
      try { ac.abort(); } catch { }
      chats.delete(id);
    }
  });
  ipcMain.handle('tts:speak', async (_e, { text }) => {
    return await tts.synthesize(text);
  });
  ipcMain.on('pcAudio:speaking', (_e, speaking) => {
    sendPcAudioCmd({ cmd: 'mute', on: Boolean(speaking) });
  });
  ipcMain.handle('pcAudio:listenOnce', async () => {
    return await listenPcAudioOnce();
  });
  ipcMain.handle('discord:speakVc', async (_e, { text }) => {
    return await discordBot?.speakInVoice(text);
  });
  ipcMain.handle('discord:sendTo', async (_e, req) => {
    return (await discordBot?.sendTo(req)) || { ok: false, error: 'not_configured' };
  });
  ipcMain.on('audio:outputs', (_e, list) => {
    if (Array.isArray(list)) {
      audioOutputs = list;
      rebuildTray();
    }
  });
  ipcMain.handle('settings:state', async (_e, refresh) => {
    if (refresh) await refreshAudioDevices();
    return {
      config: config.load(),
      mics: audioMics,
      outputs: audioOutputs,
      loopbacks: audioLoopbacks,
      voiceStatus,
      hasCustomTts: fs.existsSync(path.join(tts.VOICE_DIR, 'custom_tts.py')),
    };
  });
  ipcMain.handle('audio:setDevice', (_e, { kind, value }) => {
    setAudioDevice(kind, value);
    return { ok: true };
  });
  ipcMain.handle('pcAudio:toggle', (_e, on) => {
    toggleHearPc(Boolean(on));
    return { ok: true };
  });
  ipcMain.handle('audio:testVoice', () => {
    sendCommand('testVoice');
    return { ok: true };
  });
  ipcMain.handle('voice:installDeps', () => {
    installVoiceDeps();
    return { ok: true };
  });
  ipcMain.handle('menu:getModel', () => {
    rebuildTray();
    return { items: lastCyberMenuModel };
  });
  ipcMain.handle('menu:action', (_e, { id, value }) => {
    const fn = menuActionMap.get(id);
    if (fn) {
      try { fn(value); } catch (err) { log('[menu:action error]', err.message); }
    }
    rebuildTray();
    return { ok: Boolean(fn), items: lastCyberMenuModel };
  });
  // she looks at your screen (look.js): the picture first, then what her AI says about it
  ipcMain.handle('look:snap', async () => {
    try {
      const id = randomUUID();
      snaps.set(id, await snapScreen());
      setTimeout(() => snaps.delete(id), 120000);
      return { ok: true, id };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('look:cursor', async () => {
    try {
      const id = randomUUID();
      const res = await snapCursor();
      snaps.set(id, res.image);
      setTimeout(() => snaps.delete(id), 120000);
      return { ok: true, id, cursor: res.cursor };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('look:say', (_e, request) => sayAboutSnap(request || {}));
  ipcMain.handle('pc:lock', async () => {
    try {
      await pcControl.lockWorkstation();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('pc:sleep', async () => {
    try {
      await pcControl.sleepWorkstation();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('pc:shutdown', async (_e, { seconds = 3600 } = {}) => {
    try {
      await pcControl.scheduleShutdown(seconds);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('pc:cancelShutdown', async () => {
    try {
      await pcControl.cancelShutdown();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('pc:volume', async (_e, { action = 'mute', level = 50 } = {}) => {
    try {
      if (action === 'up') await pcControl.volumeUp(5);
      else if (action === 'down') await pcControl.volumeDown(5);
      else if (action === 'set') await pcControl.volumeSet(level);
      else await pcControl.volumeMute();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('pc:status', async () => {
    try {
      const win = lastWindows?.active?.title || lastWindows?.title || null;
      return { ok: true, status: pcControl.getSystemStatus(win, null) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  // how hard the processor works, in %, since the last time she asked (pc.js)
  let cpuBefore = null;
  ipcMain.handle('pc:cpu', () => {
    const now = os.cpus().map(({ times: t }) => ({ idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq }));
    const before = cpuBefore;
    cpuBefore = now;
    if (!before) return null;
    let idle = 0, total = 0;
    now.forEach((c, i) => {
      idle += c.idle - (before[i]?.idle || 0);
      total += c.total - (before[i]?.total || 0);
    });
    return total > 0 ? Math.round(100 * (1 - idle / total)) : null;
  });
  // where her AI runs, for what she tells you before she looks: { local, provider, model }
  ipcMain.handle('look:where', () => {
    const cfg = config.load();
    const model = pickModel(cfg);
    const provider = cfg.provider === 'ollama' && ollama.isCloud(model) ? 'Ollama' : llm.PROVIDERS[cfg.provider]?.label || cfg.provider;
    return { local: llm.isLocal(cfg.provider, cfg, model), provider, model };
  });
  ipcMain.handle('chat:memory', () => readMemory().history || []);
  ipcMain.on('chat:remember', (_e, history) => Array.isArray(history) && saveMemory({ history }));
  ipcMain.on('chat:ollama', () => shell.openExternal(OLLAMA_SITE));
  // setting her up with buttons (setup.js): Ollama and a model, or a key, or an address
  const progress = (payload) => overlay?.webContents.send('setup:progress', payload);
  let pulling = null; // AbortController of the model being fetched
  ipcMain.handle('setup:info', async () => {
    // the free cloud models too, when Ollama is up and you're signed in to it
    const { free } = (await ollama.models().catch(() => null)) ? await refreshCloud() : { free: [] };
    return { models: setup.MODELS, cloud: free, ram: os.totalmem(), keyed: Object.keys(setup.KEY_PAGES) };
  });
  ipcMain.handle('setup:ollama', () => setup.ollamaState());
  ipcMain.handle('setup:install', () => setup.installOllama((line) => progress({ kind: 'install', line })));
  ipcMain.handle('setup:start', async () => {
    const res = await setup.startOllama();
    await refreshModels();
    return res;
  });
  ipcMain.handle('setup:pull', async (_e, name) => {
    if (!setup.MODELS.some((m) => m.name === name) && !cloud.free.includes(name)) return { ok: false, error: 'unknown model' };
    pulling?.abort();
    const abort = new AbortController();
    pulling = abort;
    try {
      const model = await fetchModel(name, (p) => progress({ kind: 'pull', ...p }), abort.signal);
      return { ok: true, model };
    } catch (err) {
      return { ok: false, error: abort.signal.aborted ? 'stopped' : err.message };
    } finally {
      if (pulling === abort) pulling = null;
    }
  });
  ipcMain.on('setup:cancel', () => pulling?.abort());
  // who answers her chat, with its key or address if it needs one: saved, tried, and undone if it fails
  ipcMain.handle('setup:use', async (_e, { provider, key, url }) => {
    if (!llm.PROVIDERS[provider]) return { ok: false, error: 'unknown provider' };
    const before = config.load();
    const patch = { provider };
    if (key) patch.apiKeys = { ...before.apiKeys, [provider]: setup.sealKey(String(key).trim()) };
    if (url) patch.customUrl = String(url).trim();
    updateConfig(patch);
    const models = await refreshModels();
    if (models?.length) return { ok: true, model: pickModel() };
    const error = models ? 'no model' : chatError || 'offline';
    updateConfig({ provider: before.provider, apiKeys: before.apiKeys, customUrl: before.customUrl });
    await refreshModels();
    return { ok: false, error };
  });
  ipcMain.on('setup:keyPage', (_e, provider) => setup.KEY_PAGES[provider] && shell.openExternal(setup.KEY_PAGES[provider]));
  ipcMain.handle('setup:launch', (_e, integration) => setup.launchThroughOllama(integration));
  // closing an app you asked her to close, once you've clicked to confirm (apps.js)
  const appInfo = (app) => app && { name: app.process, label: app.label };
  ipcMain.handle('apps:list', async () => (await apps.list().catch(() => [])).map(appInfo));
  ipcMain.handle('apps:find', async (_e, wanted) => appInfo(await apps.find(wanted).catch(() => null)));
  ipcMain.handle('apps:close', (_e, { name, force }) => apps.close(name, { force }).catch((err) => ({ error: err.message })));
  ipcMain.handle('apps:closeByName', (_e, { name, force }) => apps.closeByName(name, { force }).catch((err) => ({ ok: false, error: err.message })));
  // opening things you ask her to (launch.js): an app or a game, your music, a website
  ipcMain.handle('apps:findLaunch', async (_e, text) => {
    const item = await launch.find(String(text || '')).catch(() => null);
    return item && { ...item, risky: launch.risky(item) }; // a program or a script: behind a button
  });
  ipcMain.handle('apps:youtube', (_e, query) => launch.youtube(query).catch(() => null));
  ipcMain.handle('apps:roblox', (_e, query) => launch.roblox(query).catch(() => null));
  // your files (files.js): a search, opening what it found, a screenshot, a search on the web
  ipcMain.handle('files:search', (_e, query) => files.search(query).catch(() => []));
  ipcMain.handle('files:open', (_e, { file, reveal }) => files.open(String(file), { reveal: Boolean(reveal) }).then(() => true, () => false));
  ipcMain.handle('files:screenshot', () => files.screenshot(targetDisplay()).catch(() => null));
  ipcMain.handle('web:search', (_e, query) => {
    const q = String(query || '').trim().slice(0, 300);
    if (!q) return false;
    return shell.openExternal(`https://www.google.com/search?q=${encodeURIComponent(q)}`).then(() => true, () => false);
  });
  ipcMain.handle('apps:launch', (_e, item) => launch.launch(item).then(() => ({ ok: true }), (err) => ({ ok: false, error: err.message })));
  ipcMain.handle('apps:media', async (_e, action) => {
    const ok = await pcControl.mediaControl(action);
    if (ok) return true;
    return launch.media(action);
  });
  // your PC itself, from her chat: settings, what's left, sound, snip, windows, theme, power, and
  // taking care of it (what slows it, space, startup, updates, devices, setups, game mode, internet)
  ipcMain.handle('pc:do', (_e, req) => Promise.resolve(system.act(req, {
    display: targetDisplay(),
    progress: (p) => overlay?.webContents.send('pc:progress', p), // what takes a while: in her ticker
  })).catch(() => null));
  // how long since you last touched the keyboard or the mouse, in seconds (her health breaks)
  ipcMain.handle('pc:idle', () => powerMonitor.getSystemIdleTime());
  ipcMain.handle('apps:music', (_e, query) => launch.music(query).catch(() => false));
  ipcMain.handle('apps:site', (_e, address) => launch.site(address).catch(() => false));
  // games
  ipcMain.handle('games:list', () => games.loadGames());
  ipcMain.handle('games:launch', (_e, game) => {
    const ok = games.launchGame(game);
    if (ok) sendCommand('reactGame', { name: game.name });
    return ok;
  });
  ipcMain.handle('games:openConfig', () => games.openConfig());
  // folders
  ipcMain.handle('folders:list', () => folders.loadFolders());
  ipcMain.handle('folders:open', (_e, folder) => folders.openFolder(folder));
  ipcMain.handle('folders:openConfig', () => folders.openConfig());
  ipcMain.handle('animations:openDir', () => shell.openPath(ensureAnimationsDir()));
  ipcMain.handle('sounds:openDir', () => {
    const dir = userSoundsDir();
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  });
  ipcMain.handle('config:openDir', () => shell.openPath(app.getPath('userData')));
  // logging from renderer
  ipcMain.on('capri:log', (_e, ...args) => log('[renderer]', ...args));
  // web tools & weather
  ipcMain.handle('web:weather', (_e, city) => webTools.getWeather(city));
  ipcMain.handle('web:searchData', (_e, query) => webTools.searchWeb(query));
  // deep pc search & game resolver
  ipcMain.handle('pc:deepSearch', (_e, { query, options }) => pcSearch.searchFiles(query, options));
  ipcMain.handle('pc:findGame', (_e, query) => pcSearch.findGameOrApp(query));
  ipcMain.handle('pc:findPath', (_e, query) => pcSearch.findPath(query));
  ipcMain.handle('pc:disks', () => pcSearch.listDisks());
  // typing to her: the overlay takes the keyboard while the chat is open, and gives it back after
  ipcMain.on('overlay:focus', (_e, on) => {
    if (!overlay) return;
    overlay.setFocusable(Boolean(on));
    if (on) overlay.focus();
    else overlay.blur();
  });
  // her report card's copy button: a picture of that part of the overlay, on the clipboard
  ipcMain.handle('panel:copy', async (_e, rect) => {
    const image = await overlay.webContents.capturePage(rect);
    if (image.isEmpty()) return false;
    const png = new Blob([image.toPNG()], { type: 'image/png' });
    await clipboard.write([new ClipboardItem({ 'image/png': png })]);
    return true;
  });
  // her guide: where her tray icon is (it lives in the taskbar, off the overlay, hence overlay
  // coordinates past its edge), and the corner by the clock in case Windows hid it behind the ^
  ipcMain.handle('guide:tray', () => {
    const o = overlay.getBounds();
    const d = targetDisplay().bounds;
    const b = tray?.getBounds();
    const icon = b && b.width > 0 ? { x: b.x - o.x, y: b.y - o.y, w: b.width, h: b.height } : null;
    const corner = { x: d.x + d.width - 150 - o.x, y: d.y + d.height - 44 - o.y, w: 140, h: 40 };
    return { icon, corner };
  });
  // her guide: Claude Code's folder (~/.claude) in Explorer, its settings file selected
  ipcMain.handle('guide:claudeFolder', () => {
    const file = activeHooks().status().file;
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) return { found: false, dir };
    if (fs.existsSync(file)) shell.showItemInFolder(file);
    else shell.openPath(dir);
    return { found: true, dir, file: fs.existsSync(file), label: fs.existsSync(file) ? path.basename(file) : path.basename(dir) };
  });
  ipcMain.handle('sounds:list', () => {
    try {
      return fs.readdirSync(userSoundsDir())
        .filter((f) => SOUND_EXT.test(f))
        .map((f) => ({ name: f.replace(SOUND_EXT, '').toLowerCase(), url: `capri://usersounds/${encodeURIComponent(f)}` }));
    } catch {
      return [];
    }
  });
}

// Only in --dev: lets scripts drive the overlay and grab frames of it (no desktop content, just our window).
const testWins = new Map(); // name -> test window

async function debugHandler(route, body) {
  if (!DEV) throw new Error('debug routes need --dev');
  if (route === 'command') {
    sendCommand(body.name, body);
    return { ok: true };
  }
  if (route === 'reload') {
    overlay.webContents.reloadIgnoringCache();
    return { ok: true };
  }
  if (route === 'unhook') {
    // the pointer no longer passed on to her, as when Windows drops the mouse hook
    overlay.setIgnoreMouseEvents(true);
    return { ok: true };
  }
  if (route === 'testwin') {
    // plain windows to sit on, opened without stealing focus, by name (`id`, default "main");
    // each one opened goes in front of the others. { open: false } without an id closes them all.
    const id = body.id ?? 'main';
    if (!body.open && body.id === undefined) {
      for (const win of testWins.values()) win.destroy();
      testWins.clear();
      return { ok: true };
    }
    testWins.get(id)?.destroy();
    testWins.delete(id);
    if (body.open) {
      const b = overlay.getBounds();
      const win = new BrowserWindow({
        x: b.x + (body.x ?? 300), y: b.y + (body.y ?? 380), width: body.w ?? 720, height: body.h ?? 380,
        show: false, alwaysOnTop: true, title: `Capri test window ${id}`, backgroundColor: '#1b1726',
      });
      win.loadURL('data:text/html,<body style="background:%231b1726"></body>');
      win.showInactive();
      testWins.set(id, win);
    }
    return { ok: true };
  }
  if (route === 'movewin' && testWins.has(body.id ?? 'main')) {
    const win = testWins.get(body.id ?? 'main');
    const [x, y] = win.getPosition();
    win.setPosition(x + (body.dx || 0), y + (body.dy || 0));
    return { ok: true };
  }
  if (route === 'mouse') {
    // the pointer moving over the overlay (css px), and clicking if asked, without touching the real one
    const at = { x: Math.round(body.x), y: Math.round(body.y) };
    overlay.webContents.sendInputEvent({ type: 'mouseMove', ...at });
    if (body.click) {
      overlay.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...at });
      overlay.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...at });
    }
    return { ok: true };
  }
  if (route === 'menu') {
    // her menu as labels, and a click on one of them if asked ({ click: 'beam:cloud · ...' })
    const items = (menu) => menu.items.filter((i) => i.label).map((i) => (i.submenu ? { [i.label]: items(i.submenu) } : i.label));
    const find = (menu) => menu.items.reduce((hit, i) => hit || (i.label === body.click ? i : i.submenu && find(i.submenu)), null);
    if (body.click) find(trayMenu)?.click();
    return { ok: true, value: items(trayMenu) };
  }
  if (route === 'eval') {
    // a look inside the overlay (app.js puts what's there on window.dev in --dev)
    return { ok: true, value: await overlay.webContents.executeJavaScript(String(body.js || 'null')) };
  }
  if (route === 'drag') {
    // a drag over the overlay with a stand-in pointer, the real one untouched: the button goes down
    // at the first point, follows the others (each `ms` after the one before), and comes up at the last
    const points = Array.isArray(body.points) ? body.points : [];
    if (!points.length) throw new Error('drag needs points');
    const at = (p) => ({ x: Math.round(p.x), y: Math.round(p.y) });
    overlay.webContents.sendInputEvent({ type: 'mouseMove', ...at(points[0]) });
    overlay.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...at(points[0]) });
    for (const p of points.slice(1)) {
      await new Promise((r) => setTimeout(r, p.ms ?? 16));
      overlay.webContents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], ...at(p) });
    }
    if (body.up !== false) overlay.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...at(points.at(-1)) });
    return { ok: true };
  }
  if (route === 'type') {
    // typing into the overlay (her chat), and Enter if asked
    if (body.text) await overlay.webContents.insertText(body.text);
    if (body.enter) {
      overlay.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      overlay.webContents.sendInputEvent({ type: 'char', keyCode: 'Return' });
      overlay.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    }
    return { ok: true };
  }
  if (route === 'capture') {
    const image = await overlay.webContents.capturePage();
    // installed, the app's own folder is read-only: its data folder instead
    const dir = path.join(app.isPackaged ? app.getPath('userData') : ROOT, 'captures');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${(body.name || 'frame').replace(/[^\w-]/g, '')}.png`);
    fs.writeFileSync(file, image.toPNG());
    return { ok: true, file };
  }
  throw new Error('unknown debug route');
}

// How her window is drawn, set before Electron starts (her menu › Display). On some PCs her see-through
// window shows up black (NVIDIA with FXAA, MFAA or HDR on, for one): drawing it through OpenGL, or
// without the graphics card, often fixes it.
function applyRender() {
  const { render } = config.load();
  if (render === 'gl') app.commandLine.appendSwitch('use-angle', 'gl');
  if (render === 'software') {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('enable-unsafe-swiftshader'); // her drawing still needs WebGL, done on the CPU
  }
  // --dev: what Chromium ended up drawing with
  if (DEV) app.whenReady().then(() => setTimeout(() => console.log('[capri] display:', render, JSON.stringify(app.getGPUFeatureStatus())), 4000));
}

let voiceProcess = null;
let voiceStopping = false;
let voiceRestartTimer = null;
let voiceRestartCount = 0;

function getVoskModelDir() {
  const candidates = [
    path.join(process.resourcesPath || '', 'vosk-model-small-ru-0.22'),
    path.join(ROOT, 'vosk-model-small-ru-0.22'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return '';
}

function setAudioDevice(kind, value) {
  const val = String(value || '').trim();
  if (kind === 'mic') {
    updateConfig({ micDevice: val });
    stopVoiceEngine();
    voiceStopping = false;
    voiceRestartCount = 0;
    setTimeout(() => startVoiceEngine(), 300);
  } else if (kind === 'output') {
    updateConfig({ ttsOutputDevice: val });
  } else if (kind === 'loopback') {
    updateConfig({ loopbackDevice: val });
    if (config.load().hearPc) {
      stopPcAudioEngine();
      setTimeout(() => startPcAudioEngine(), 450);
    }
  }
}

function refreshAudioDevices() {
  sendCommand('refreshAudioOutputs');
  return new Promise((resolve) => {
    const scriptPath = path.join(__dirname, 'voice_engine.py').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    if (!fs.existsSync(scriptPath)) return resolve(false);
    const pythonExe = getPythonExe();
    const proc = spawn(pythonExe, ['-u', scriptPath, '--list-devices'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const t = setTimeout(() => { try { proc.kill(); } catch { } resolve(false); }, 6000);
    proc.stdout.on('data', (c) => { out += c.toString(); });
    proc.on('error', () => { clearTimeout(t); resolve(false); });
    proc.on('exit', () => {
      clearTimeout(t);
      try {
        const line = out.trim().split('\n').pop();
        const data = JSON.parse(line);
        if (data?.ok) {
          audioMics = Array.isArray(data.mics) ? data.mics : [];
          audioLoopbacks = Array.isArray(data.loopbacks) ? data.loopbacks : [];
          rebuildTray();
          return resolve(true);
        }
      } catch { }
      resolve(false);
    });
  });
}

function installVoiceDeps() {
  const pkgs = FRIEND_EDITION
    ? 'sounddevice vosk SpeechRecognition numpy scipy pyaudiowpatch edge-tts requests pycaw comtypes'
    : 'sounddevice vosk SpeechRecognition numpy scipy pyaudiowpatch edge-tts requests discord.py PyNaCl davey pycaw comtypes';
  const pyHint = getPythonExe();
  const batLines = [
    '@echo off',
    'chcp 65001 >nul',
    'title Capri Voice Engine Installer',
    'echo ======================================================',
    'echo   Capri Desktop - Voice Engine Setup',
    'echo ======================================================',
    'echo.',
    `set "PYEXE=${pyHint}"`,
    'if not exist "%PYEXE%" set "PYEXE=python"',
    '"%PYEXE%" --version >nul 2>&1',
    'if errorlevel 1 (',
    '  py -3 --version >nul 2>&1',
    '  if not errorlevel 1 (',
    '    for /f "delims=" %%I in (\'py -3 -c "import sys; print(sys.executable)"\') do set "PYEXE=%%I"',
    '  ) else (',
    '    echo [ERROR] Python 3 not found on this PC!',
    '    echo Download Python 3.12 from https://www.python.org/downloads/',
    '    echo IMPORTANT: Check "Add Python to PATH" during installation.',
    '    echo.',
    '    pause',
    '    exit /b 1',
    '  )',
    ')',
    'echo Using Python: %PYEXE%',
    'echo Installing voice and audio packages...',
    '"%PYEXE%" -m pip install --upgrade pip',
    `"%PYEXE%" -m pip install ${pkgs}`,
    'if errorlevel 1 (',
    '  echo.',
    '  echo [WARN] Some packages failed. Check internet connection and try again.',
    ') else (',
    '  echo.',
    '  echo [OK] All voice packages installed! Capri is restarting voice engine.',
    ')',
    'echo.',
    'pause',
  ];
  const tmpBat = path.join(os.tmpdir(), 'capri_install_voice.bat');
  try {
    fs.writeFileSync(tmpBat, batLines.join('\r\n') + '\r\n', 'utf8');
    const child = spawn('cmd.exe', ['/c', 'start', '""', tmpBat], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch (err) {
    log('[voice] failed to launch installer bat:', err.message);
  }
  setTimeout(() => {
    refreshAudioDevices();
    stopVoiceEngine();
    voiceStopping = false;
    voiceRestartCount = 0;
    startVoiceEngine();
  }, 18000);
}

function startVoiceEngine() {
  if (voiceProcess || voiceStopping) return;
  if (voiceRestartTimer) {
    clearTimeout(voiceRestartTimer);
    voiceRestartTimer = null;
  }
  const scriptPath = path.join(__dirname, 'voice_engine.py').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  if (!fs.existsSync(scriptPath)) {
    log('[voice] voice_engine.py not found at:', scriptPath);
    voiceStatus = { ready: false, device: '', error: 'script missing' };
    return;
  }
  const pythonExe = getPythonExe();
  const cfg = config.load();
  const voskDir = getVoskModelDir();
  log('[voice] starting voice engine:', pythonExe, scriptPath, cfg.micDevice ? `(mic: ${cfg.micDevice})` : '(default mic)');
  try {
    voiceProcess = spawn(pythonExe, ['-u', scriptPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CAPRI_MIC_DEVICE: cfg.micDevice || '',
        CAPRI_VOSK_MODEL: voskDir,
      },
    });
    voiceProcess.on('error', (err) => {
      log('[voice:error]', err.message);
      voiceStatus = { ready: false, device: '', error: err.code === 'ENOENT' ? 'Python not found' : err.message };
      if (err.code === 'ENOENT') voiceRestartCount = 99;
      rebuildTray();
    });
    let buffer = '';
    voiceProcess.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.event === 'ready') {
            voiceRestartCount = 0;
            voiceStatus = { ready: true, device: msg.device || 'Default', error: '' };
            rebuildTray();
          } else if (msg.event === 'missing_deps') {
            voiceStatus = { ready: false, device: '', error: 'Missing Python packages (click Install Voice)' };
            voiceRestartCount = 99;
            rebuildTray();
          } else if (msg.event === 'error') {
            voiceStatus = { ready: false, device: '', error: msg.message || 'error' };
            rebuildTray();
          }
          log('[voice:event]', msg.event, msg.text || msg.device || msg.message || '');
          if (msg.event === 'wake') {
            overlay?.webContents.send('voice:wake');
          } else if (msg.event === 'command' && msg.text) {
            overlay?.webContents.send('voice:command', { text: msg.text });
          }
        } catch { }
      }
    });
    voiceProcess.stderr.on('data', (chunk) => {
      log('[voice:stderr]', chunk.toString().trim());
    });
    voiceProcess.on('exit', (code) => {
      log('[voice] exited with code:', code);
      voiceProcess = null;
      if (!voiceStopping && voiceRestartCount < 8) {
        voiceRestartCount += 1;
        const delayMs = Math.min(15000, 2000 * voiceRestartCount);
        log('[voice] scheduling auto-restart in', delayMs, 'ms (attempt', voiceRestartCount + ')');
        voiceRestartTimer = setTimeout(() => {
          voiceRestartTimer = null;
          startVoiceEngine();
        }, delayMs);
      }
    });
  } catch (err) {
    log('[voice] failed to start voice engine:', err.message);
  }
}

function stopVoiceEngine() {
  voiceStopping = true;
  if (voiceRestartTimer) {
    clearTimeout(voiceRestartTimer);
    voiceRestartTimer = null;
  }
  if (voiceProcess) {
    try {
      execSync(`taskkill /F /PID ${voiceProcess.pid} /T`, { stdio: 'ignore' });
    } catch { }
    voiceProcess = null;
  }
}

// --- Windows WASAPI Loopback (Hear PC / Discord audio on toggle or "послушай голос в моей голове") ---
let pcAudioProcess = null;
let pcAudioStopping = false;
let pcAudioRestartTimer = null;
let pcAudioRestartCount = 0;
const pcAudioPending = new Map();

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

function getPcAudioScriptPath() {
  const unpacked = path.join(__dirname, 'pc_audio_engine.py').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  if (fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, 'pc_audio_engine.py');
}

function sendPcAudioCmd(obj) {
  if (!pcAudioProcess || !pcAudioProcess.stdin || pcAudioProcess.stdin.destroyed) return false;
  try {
    pcAudioProcess.stdin.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch {
    return false;
  }
}

function startPcAudioEngine() {
  if (pcAudioProcess) return;
  pcAudioStopping = false;
  if (pcAudioRestartTimer) {
    clearTimeout(pcAudioRestartTimer);
    pcAudioRestartTimer = null;
  }
  const scriptPath = getPcAudioScriptPath();
  if (!fs.existsSync(scriptPath)) {
    log('[pcAudio] pc_audio_engine.py not found at:', scriptPath);
    return;
  }
  const pythonExe = getPythonExe();
  const cfg = config.load();
  const voskDir = getVoskModelDir();
  log('[pcAudio] starting loopback engine:', pythonExe, scriptPath, cfg.loopbackDevice ? `(dev: ${cfg.loopbackDevice})` : '(default)');
  try {
    pcAudioProcess = spawn(pythonExe, ['-u', scriptPath], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CAPRI_LOOPBACK_DEVICE: cfg.loopbackDevice || '',
        CAPRI_VOSK_MODEL: voskDir,
      },
    });
    pcAudioProcess.on('error', (err) => log('[pcAudio:error]', err.message));
    let buffer = '';
    pcAudioProcess.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.event === 'ready') pcAudioRestartCount = 0;
          log('[pcAudio:event]', msg.event, msg.text || msg.name || msg.message || '');
          if (msg.event === 'pc_command' && msg.text) {
            overlay?.webContents.send('pcAudio:command', { text: msg.text, raw: msg.raw || msg.text });
          } else if (msg.event === 'listen_once_result' && msg.reqId) {
            const pending = pcAudioPending.get(msg.reqId);
            if (pending) {
              clearTimeout(pending.timer);
              pcAudioPending.delete(msg.reqId);
              pending.resolve({ ok: msg.ok !== false, text: msg.text || '', silent: Boolean(msg.silent), fromBuffer: Boolean(msg.fromBuffer) });
            }
          }
        } catch { }
      }
    });
    pcAudioProcess.stderr.on('data', (chunk) => {
      const s = chunk.toString().trim();
      if (s) log('[pcAudio:stderr]', s);
    });
    pcAudioProcess.on('exit', (code) => {
      log('[pcAudio] exited with code:', code);
      pcAudioProcess = null;
      for (const [reqId, p] of pcAudioPending.entries()) {
        clearTimeout(p.timer);
        p.resolve({ ok: false, text: '', silent: true, error: 'engine_stopped' });
        pcAudioPending.delete(reqId);
      }
      if (!pcAudioStopping && config.load().hearPc && pcAudioRestartCount < 6) {
        pcAudioRestartCount += 1;
        const delayMs = Math.min(12000, 2000 * pcAudioRestartCount);
        pcAudioRestartTimer = setTimeout(() => {
          pcAudioRestartTimer = null;
          if (config.load().hearPc) startPcAudioEngine();
        }, delayMs);
      }
    });
  } catch (err) {
    log('[pcAudio] failed to start:', err.message);
  }
}

function stopPcAudioEngine() {
  pcAudioStopping = true;
  if (pcAudioRestartTimer) {
    clearTimeout(pcAudioRestartTimer);
    pcAudioRestartTimer = null;
  }
  if (pcAudioProcess) {
    sendPcAudioCmd({ cmd: 'stop' });
    const pid = pcAudioProcess.pid;
    pcAudioProcess = null;
    setTimeout(() => {
      try { execSync(`taskkill /F /PID ${pid} /T`, { stdio: 'ignore' }); } catch { }
    }, 350);
  }
}

function toggleHearPc(forceState) {
  const cur = Boolean(config.load().hearPc);
  const next = typeof forceState === 'boolean' ? forceState : !cur;
  updateConfig({ hearPc: next });
  if (next) startPcAudioEngine();
  else stopPcAudioEngine();
  sendCommand('reactHearPc', { on: next });
}

function listenPcAudioOnce() {
  return new Promise((resolve) => {
    if (pcAudioProcess) {
      const reqId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => {
        pcAudioPending.delete(reqId);
        resolve({ ok: false, text: '', silent: true, error: 'timeout' });
      }, 13000);
      pcAudioPending.set(reqId, { resolve, timer });
      if (!sendPcAudioCmd({ cmd: 'listen_once', reqId })) {
        clearTimeout(timer);
        pcAudioPending.delete(reqId);
        resolve({ ok: false, text: '', silent: true, error: 'send_failed' });
      }
      return;
    }

    // One-shot fast loopback capture when continuous hearPc daemon is OFF
    const scriptPath = getPcAudioScriptPath();
    if (!fs.existsSync(scriptPath)) {
      resolve({ ok: false, text: '', silent: true, error: 'script_missing' });
      return;
    }
    const pythonExe = getPythonExe();
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve(res);
    };
    const proc = spawn(pythonExe, ['-u', scriptPath, '--once'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const killTimer = setTimeout(() => {
      try { execSync(`taskkill /F /PID ${proc.pid} /T`, { stdio: 'ignore' }); } catch { }
      finish({ ok: false, text: '', silent: true, error: 'timeout' });
    }, 14000);
    let buf = '';
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.event === 'listen_once_result') {
            log('[pcAudio:once]', msg.text || '(silent)');
            finish({ ok: msg.ok !== false, text: msg.text || '', silent: Boolean(msg.silent) });
          }
        } catch { }
      }
    });
    proc.on('error', (err) => finish({ ok: false, text: '', silent: true, error: err.message }));
    proc.on('exit', () => finish({ ok: true, text: '', silent: true }));
  });
}

process.on('uncaughtException', (err) => {
  log('[FATAL uncaughtException]', err.stack || err);
});
process.on('unhandledRejection', (reason) => {
  log('[FATAL unhandledRejection]', reason);
});

function main() {
  log('[capri] main started, pid:', process.pid);
  tts.setLogger(log);
  applyRender();
  const gotLock = app.requestSingleInstanceLock();
  log('[capri] requestSingleInstanceLock:', gotLock);
  if (!gotLock) {
    log('[capri] Single instance lock failed! Another instance is running. Quitting.');
    app.quit();
    return;
  }
  app.on('second-instance', () => sendCommand('status'));
  if (process.platform === 'win32') app.setAppUserModelId('capri.desktop');

  app.whenReady().then(() => {
    nativeTheme.themeSource = 'dark';
    if (!['codex', 'claude'].includes(config.load().assistant)) config.save({ assistant: activeAssistant().id });
    serveProtocol();
    registerIpc();
    createOverlay();
    createTray();
    windowWatch = startWindowWatch({
      overlay,
      onUpdate: (data) => {
        // a click on the taskbar brings it up over her: sitting on it, her legs would vanish behind it
        if (data.taskbar && !lastWindows?.taskbar && config.load().rest === 'taskbar') raiseOverlay();
        lastWindows = data;
        overlay?.webContents.send('windows:update', data);
      },
    });
    createBridge({
      port: PORT,
      // her own Claude Code chat's hooks would cover its answer with theirs
      onEvent: (evt) => !llm.isChatSession(evt.session_id) && overlay?.webContents.send('claude:event', evt),
      onVoice: (text) => overlay?.webContents.send('voice:command', { text }),
      onDebug: DEV ? debugHandler : null,
    });
    globalShortcut.register('Control+Alt+C', () => toggleVisible());
    globalShortcut.register('Control+Alt+L', () => toggleHearPc());
    llm.restoreClaude(readMemory().claude);
    refreshModels(); // for her menu's model list
    setTimeout(() => launch.launchables().catch(() => { }), 20000); // what she can open, before you ask
    // a screen plugged in, unplugged, or rearranged: her window fitted again, and she learns of it
    const screensChanged = () => {
      fitOverlay();
      windowWatch?.refresh();
      rebuildTray();
      sendCommand('screens');
    };
    screen.on('display-metrics-changed', screensChanged);
    screen.on('display-added', screensChanged);
    screen.on('display-removed', screensChanged);
    // after sleep or a locked screen, once Windows has settled
    powerMonitor.on('resume', () => setTimeout(rearmOverlay, 2000));
    powerMonitor.on('unlock-screen', () => setTimeout(rearmOverlay, 1000));
    startVoiceEngine();
    refreshAudioDevices();
    if (config.load().hearPc) startPcAudioEngine();
    // Build/refresh lightweight PC index in background for fuzzy app/game/folder lookup
    pcIndex.rebuildAsync().then((d) => log('[pc_index] ready:', d?.count || 0, 'items')).catch(() => { });
    // Lightweight Ollama health watchdog (0% GPU — simple HTTP /api/tags ping every 90s)
    setInterval(() => {
      const cfg = config.load();
      if (cfg.provider === 'ollama' && chats.size === 0) {
        ollama.ping(1500).then((ok) => {
          if (!ok) ensureOllamaHealthy().catch(() => { });
        });
      }
    }, 90000);
    try {
      discordBot = new CapriDiscordBot({
        getConfig: () => config.load(),
        setConfig: (patch) => updateConfig(patch),
        log: (...args) => log(...args),
        onSay: (text) => {
          overlay?.webContents.send('capri:command', { name: 'say', text });
        },
        onVcSpeaking: (speaking) => {
          sendPcAudioCmd({ cmd: 'mute', on: Boolean(speaking) });
        },
        onChat: async (userPrompt) => {
          const cfg = config.load();
          if (!chatModels?.length) await refreshModels();
          const model = pickModel(cfg);
          const persona = 'You are Capri, the personality construct from Project Capricorn (Cyberpunk: Edgerunners, season 2). You live on the user\'s PC and hang out with them and their friends on Discord (text & voice). You are sassy, witty, energetic, playful, and sharp. Users may speak Russian or English, but you must ALWAYS reply in English (because your voice synthesizer speaks English). Keep replies concise and punchy (1-2 sentences in English, no markdown lists).';
          const messages = [
            { role: 'system', content: persona },
            { role: 'user', content: userPrompt },
          ];
          const text = await llm.chat(cfg.provider, llmConfig(cfg), { model, messages }, () => { }, AbortSignal.timeout(60000));
          return text.trim();
        },
        getActiveWindow: () => lastWindows?.active?.title || lastWindows?.title || null,
        getVpnStatus: () => null,
      });
      discordBot.start();
    } catch (err) {
      log('[discord] error starting discord bot:', err.message);
    }
  });

  app.on('will-quit', () => {
    stopVoiceEngine();
    stopPcAudioEngine();
    discordBot?.stop();
    globalShortcut.unregisterAll();
    windowWatch?.stop();
  });
  app.on('window-all-closed', (e) => e.preventDefault());
}

main();
