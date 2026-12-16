'use strict';

// Closing an app when you ask her to (chat.js), after you've confirmed or directly by command.
// Handles normal processes, window-title matches, and elevated (Administrator) apps via RunAs fallback.

const { execFile, exec, spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

// never these: the desktop itself, Windows' own pieces, her (Capri), Claude (she watches it) and
// Ollama (she talks through it)
const KEEP = new Set([
  'explorer', 'applicationframehost', 'textinputhost', 'shellexperiencehost', 'startmenuexperiencehost',
  'searchhost', 'searchapp', 'lockapp', 'dwm', 'capri', 'electron', 'claude', 'codex', 'ollama', 'ollama app',
]);

// Basic Russian -> English transliteration fragments for matching running Windows app titles/processes
const RU_TO_EN_HINTS = {
  'дискорд': 'discord',
  'стим': 'steam',
  'телеграм': 'telegram',
  'телега': 'telegram',
  'спотифай': 'spotify',
  'хром': 'chrome',
  'фаерфокс': 'firefox',
  'файрфокс': 'firefox',
  'яндекс': 'yandex',
  'обс': 'obs',
  'торрент': 'torrent',
  'блокнот': 'notepad',
  'калькулятор': 'calc',
  'проводник': 'explorer',
  'майнкрафт': 'minecraft',
  'роблокс': 'roblox',
  'фотошоп': 'photoshop',
  'антигравити': 'antigravity',
  'курсор': 'cursor',
  'ворд': 'winword',
  'эксель': 'excel',
  'код': 'code',
};

function powershell(script, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const full = `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`;
    const encoded = Buffer.from(full, 'utf16le').toString('base64');
    execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded,
    ], { windowsHide: true, timeout }, (err, out) => (err ? reject(err) : resolve(out.trim())));
  });
}

function runElevatedCmd(cmd, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      const escapedCmd = cmd.replace(/'/g, "''");
      const ps = `try { $p = Start-Process cmd.exe -ArgumentList @('/c', '${escapedCmd}') -Verb RunAs -WindowStyle Hidden -PassThru; if ($p) { [void]$p.WaitForExit(6000) }; exit 0 } catch [System.ComponentModel.Win32Exception] { if ($_.Exception.NativeErrorCode -eq 1223) { exit 1223 } else { exit 1 } } catch { exit 1 }`;
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish({ ok: false, timedOut: true });
      }, timeoutMs);
      child.on('error', () => {
        clearTimeout(timer);
        finish({ ok: false });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        finish({ ok: code === 0, cancelled: code === 1223 });
      });
    } catch {
      finish({ ok: false });
    }
  });
}

function getForegroundProcess() {
  return new Promise((resolve) => {
    const script = `
Add-Type -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
'@ -Name Win32 -Namespace Win32Utils -ErrorAction SilentlyContinue

$h = [Win32Utils.Win32]::GetForegroundWindow()
$pidVal = 0
[void][Win32Utils.Win32]::GetWindowThreadProcessId($h, [ref]$pidVal)
$p = Get-Process -Id $pidVal -ErrorAction SilentlyContinue

$currPid = ${process.pid}
while ($h -ne [IntPtr]::Zero -and ($p -eq $null -or $p.Id -eq $currPid -or $p.ProcessName -match 'capri|electron')) {
  $h = [Win32Utils.Win32]::GetWindow($h, 2) # GW_HWNDNEXT = 2
  if ($h -ne [IntPtr]::Zero -and [Win32Utils.Win32]::IsWindowVisible($h)) {
    $pidVal = 0
    [void][Win32Utils.Win32]::GetWindowThreadProcessId($h, [ref]$pidVal)
    $p = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
    if ($p -and $p.MainWindowTitle -and $p.Id -ne $currPid -and $p.ProcessName -notmatch 'capri|electron') {
      break
    }
  }
}
if ($p) {
  Write-Output "$($p.ProcessName)|$($p.Id)|$($p.MainWindowTitle)"
}
`;
    powershell(script, 3000).then((stdout) => {
      if (!stdout) return resolve(null);
      const lines = stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const lastLine = lines[lines.length - 1];
      if (!lastLine) return resolve(null);
      const parts = lastLine.split('|');
      if (parts.length >= 2) {
        resolve({ name: parts[0], pid: parseInt(parts[1], 10), title: parts.slice(2).join('|') });
      } else {
        resolve(null);
      }
    }).catch(() => resolve(null));
  });
}

// [{ name, process, label, title, ids }]: one per program with a window open ("AM Music", "Discord"...)
async function list() {
  if (process.platform !== 'win32') return [];
  const out = await powershell(
    'Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | '
    + 'ForEach-Object { [pscustomobject]@{ id = $_.Id; name = $_.ProcessName; label = $_.Description; title = $_.MainWindowTitle } } | '
    + 'ConvertTo-Json -Compress',
  );
  const rows = [].concat(out ? JSON.parse(out) : []);
  const apps = new Map();
  for (const { id, name, label, title } of rows) {
    if (id === process.pid || KEEP.has(name.toLowerCase())) continue;
    const app = apps.get(name) || { name, process: name, label: label || '', title: title || '', ids: [] };
    app.ids.push(id);
    if (!app.title && title) app.title = title;
    apps.set(name, app);
  }
  return [...apps.values()];
}

const simple = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// The open app that `wanted` names, by its process name, description, or window title.
async function find(wanted) {
  const key = simple(wanted);
  if (key.length < 2) return null;
  const hintKey = RU_TO_EN_HINTS[key] || '';
  const searchKeys = hintKey ? [key, hintKey] : [key];

  const apps = await list();
  const score = (app) => {
    const names = [simple(app.name), simple(app.label), simple(app.title)].filter(Boolean);
    for (const k of searchKeys) {
      if (names.includes(k)) return 3;
      if (names.some((n) => n.startsWith(k) || k.startsWith(n))) return 2;
      if (k.length >= 3 && names.some((n) => n.includes(k) || k.includes(n))) return 1;
    }
    return 0;
  };
  const best = apps.map((app) => [score(app), app]).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0])[0];
  return best ? best[1] : null;
}

// Known aliases for game & application process names on Windows
const PROCESS_ALIASES = [
  { match: /(?:^|[^\p{L}\d])(?:дедлок[а-я]*|дэдлок[а-я]*|deadlock|дед\s*лок|the\s*lock|зе\s*лок|dead\s*lock|закрытый\s*блог|лок|lock|дед|дэд|deadl)(?:$|[^\p{L}\d])/iu, exes: ['deadlock', 'project8', 'vconsole2'], name: 'Deadlock' },
  { match: /(?:^|[^\p{L}\d])(?:рематч[а-я]*|rematch|матч|ремач|match)(?:$|[^\p{L}\d])/iu, exes: ['Rematch'], name: 'Rematch' },
  { match: /(?:^|[^\p{L}\d])(?:валорант[а-я]*|valorant|вал|валор|val)(?:$|[^\p{L}\d])/iu, exes: ['VALORANT', 'VALORANT-Win64-Shipping', 'RiotClientServices'], name: 'VALORANT' },
  { match: /(?:^|[^\p{L}\d])(?:лол|лиг[ауе]\s*легенд|league\s*of\s*legends|лиг[ау]|lol)(?:$|[^\p{L}\d])/iu, exes: ['LeagueClient', 'League of Legends', 'LeagueClientUx'], name: 'League of Legends' },
  { match: /(?:^|[^\p{L}\d])(?:геншин[а-я]*|genshin|генш|ги)(?:$|[^\p{L}\d])/iu, exes: ['GenshinImpact'], name: 'Genshin Impact' },
  { match: /(?:^|[^\p{L}\d])(?:хср|стар\s*рейл|старрейл|star\s*rail|honkai\s*star\s*rail|hsr)(?:$|[^\p{L}\d])/iu, exes: ['StarRail'], name: 'Honkai: Star Rail' },
  { match: /(?:^|[^\p{L}\d])(?:zzz|ззз|зенлесс|зенлес|zenless\s*zone\s*zero|zenless|зед)(?:$|[^\p{L}\d])/iu, exes: ['ZenlessZoneZero'], name: 'Zenless Zone Zero' },
  { match: /(?:^|[^\p{L}\d])(?:рв(?:\s*зере\s*йет)?|rv(?:\s*there\s*yet)?|райд|ride)(?:$|[^\p{L}\d])/iu, exes: ['Ride'], name: 'RV There Yet' },
  { match: /(?:^|[^\p{L}\d])(?:осу|osu|лазер|lazer)(?:$|[^\p{L}\d])/iu, exes: ['osu!'], name: 'osu!' },
  { match: /(?:^|[^\p{L}\d])(?:марвел[а-я]*|marvel|ривалс|rivals|marvel\s*girls|марвел\s*герлз|marvel\s*levels|марвел\s*левелс|marvel\s*ravel'?s)(?:$|[^\p{L}\d])/iu, exes: ['Marvel-Win64-Shipping', 'Marvel', 'MarvelRivals_Launcher', 'MarvelRivals'], name: 'Marvel Rivals' },
  { match: /(?:^|[^\p{L}\d])(?:дот[ауе]|доткой|дота\s*2|дота2|dota|dota\s*2)(?:$|[^\p{L}\d])/iu, exes: ['dota2', 'dota'], name: 'Dota 2' },
  { match: /(?:^|[^\p{L}\d])(?:стринов[а-я]*|strinova|калаби|calabiyau)(?:$|[^\p{L}\d])/iu, exes: ['Calabiyau', 'Strinova', 'Strinova_Launcher'], name: 'Strinova' },
  { match: /(?:^|[^\p{L}\d])(?:елден|элден|найтрейн|nightreign|elden\s*ring)(?:$|[^\p{L}\d])/iu, exes: ['eldenring', 'start_protected_game'], name: 'ELDEN RING NIGHTREIGN' },
  { match: /(?:^|[^\p{L}\d])(?:репо|repo)(?:$|[^\p{L}\d])/iu, exes: ['REPO'], name: 'R.E.P.O.' },
  { match: /(?:^|[^\p{L}\d])(?:риск\s*оф\s*рейн|risk\s*of\s*rain|ror2)(?:$|[^\p{L}\d])/iu, exes: ['Risk of Rain 2'], name: 'Risk of Rain 2' },
  { match: /(?:^|[^\p{L}\d])(?:планет\s*крафтер|planet\s*crafter)(?:$|[^\p{L}\d])/iu, exes: ['Planet Crafter'], name: 'The Planet Crafter' },
  { match: /(?:^|[^\p{L}\d])(?:фаерфокс[а-я]*|файрфокс[а-я]*|firefox|лис[ау]|мозилл[ау]|mozilla)(?:$|[^\p{L}\d])/iu, exes: ['firefox'], name: 'Firefox' },
  { match: /(?:^|[^\p{L}\d])(?:гугл[а-я]*|google|браузер[а-я]*|хром[а-я]*|chrome|яндекс[а-я]*|yandex|эдж|edge)(?:$|[^\p{L}\d])/iu, exes: ['chrome', 'firefox', 'msedge', 'browser'], name: 'Browser' },
  { match: /(?:^|[^\p{L}\d])(?:твич[а-я]*|twitch)(?:$|[^\p{L}\d])/iu, exes: ['Twitch'], titleHint: 'Twitch', name: 'Twitch' },
  { match: /(?:^|[^\p{L}\d])(?:кс|кс2|cs|cs2|контр[а-я]*|counter\s*strike)(?:$|[^\p{L}\d])/iu, exes: ['cs2', 'csgo'], name: 'Counter-Strike 2' },
  { match: /(?:^|[^\p{L}\d])(?:апекс[а-я]*|apex)(?:$|[^\p{L}\d])/iu, exes: ['r5apex'], name: 'Apex Legends' },
  { match: /(?:^|[^\p{L}\d])(?:дбд|dead\s*by\s*daylight|дэд\s*бай\s*дэйлайт)(?:$|[^\p{L}\d])/iu, exes: ['DeadByDaylight-Win64-Shipping', 'DeadByDaylight'], name: 'Dead by Daylight' },
  { match: /(?:^|[^\p{L}\d])(?:вув[ау]|wuwa|wuthering\s*waves|вузеринг)(?:$|[^\p{L}\d])/iu, exes: ['Client-Win64-Shipping', 'Wuthering Waves'], name: 'Wuthering Waves' },
  { match: /(?:^|[^\p{L}\d])(?:бимк[ау]|beamng|бименджи)(?:$|[^\p{L}\d])/iu, exes: ['BeamNG.drive.x64', 'BeamNG.drive'], name: 'BeamNG.drive' },
  { match: /(?:^|[^\p{L}\d])(?:дискорд[а-я]*|дс|discord)(?:$|[^\p{L}\d])/iu, exes: ['Discord'], name: 'Discord' },
  { match: /(?:^|[^\p{L}\d])(?:стим[а-я]*|steam)(?:$|[^\p{L}\d])/iu, exes: ['steam'], name: 'Steam' },
  { match: /(?:^|[^\p{L}\d])(?:телеграм[а-я]*|телег[ауи]|тг|telegram)(?:$|[^\p{L}\d])/iu, exes: ['Telegram'], name: 'Telegram' },
  { match: /(?:^|[^\p{L}\d])(?:спотифай[а-я]*|спотик[а-я]*|spotify)(?:$|[^\p{L}\d])/iu, exes: ['Spotify'], name: 'Spotify' },
  { match: /(?:^|[^\p{L}\d])(?:обс[а-я]*|obs(?:\s*studio)?)(?:$|[^\p{L}\d])/iu, exes: ['obs64', 'obs32', 'obs'], name: 'OBS Studio' },
  { match: /(?:^|[^\p{L}\d])(?:торрент[а-я]*|кьюбит[а-я]*|qbittorrent|utorrent|bittorrent)(?:$|[^\p{L}\d])/iu, exes: ['qbittorrent', 'uTorrent', 'BitTorrent'], name: 'Torrent' },
  { match: /(?:^|[^\p{L}\d])(?:антигравити|antigravity)(?:$|[^\p{L}\d])/iu, exes: ['Antigravity'], name: 'Antigravity' },
  { match: /(?:^|[^\p{L}\d])(?:вс\s*код|vscode|visual\s*studio(?:\s*code)?)(?:$|[^\p{L}\d])/iu, exes: ['Code'], name: 'VS Code' },
  { match: /(?:^|[^\p{L}\d])(?:курсор[а-я]*|cursor)(?:$|[^\p{L}\d])/iu, exes: ['Cursor'], name: 'Cursor' },
  { match: /(?:^|[^\p{L}\d])(?:майнкрафт[а-я]*|майн[а-я]*|minecraft)(?:$|[^\p{L}\d])/iu, exes: ['MinecraftLauncher', 'javaw', 'Minecraft.Windows'], name: 'Minecraft' },
  { match: /(?:^|[^\p{L}\d])(?:роблокс[а-я]*|roblox)(?:$|[^\p{L}\d])/iu, exes: ['RobloxPlayerBeta', 'RobloxPlayer'], name: 'Roblox' },
  { match: /(?:^|[^\p{L}\d])(?:влс|vlc)(?:$|[^\p{L}\d])/iu, exes: ['vlc'], name: 'VLC' },
  { match: /(?:^|[^\p{L}\d])(?:потплеер[а-я]*|potplayer)(?:$|[^\p{L}\d])/iu, exes: ['PotPlayerMini64', 'PotPlayer64', 'PotPlayerMini'], name: 'PotPlayer' },
  { match: /(?:^|[^\p{L}\d])(?:фотошоп[а-я]*|photoshop)(?:$|[^\p{L}\d])/iu, exes: ['Photoshop'], name: 'Photoshop' },
  { match: /(?:^|[^\p{L}\d])(?:ворд[а-я]*|word)(?:$|[^\p{L}\d])/iu, exes: ['WINWORD'], name: 'Word' },
  { match: /(?:^|[^\p{L}\d])(?:эксел[ьа-я]*|excel)(?:$|[^\p{L}\d])/iu, exes: ['EXCEL'], name: 'Excel' },

  { match: /(?:^|[^\p{L}\d])(?:блокнот[а-я]*|notepad)(?:$|[^\p{L}\d])/iu, exes: ['notepad'], name: 'Notepad' },
  { match: /(?:^|[^\p{L}\d])(?:пейнт[а-я]*|paint)(?:$|[^\p{L}\d])/iu, exes: ['mspaint'], name: 'Paint' },
  { match: /(?:^|[^\p{L}\d])(?:калькулятор[а-я]*|calc|calculator)(?:$|[^\p{L}\d])/iu, exes: ['CalculatorApp', 'calc'], name: 'Calculator' },
  { match: /(?:^|[^\p{L}\d])(?:диспетчер(?:\s+задач)?|таск\s*менеджер|taskmgr)(?:$|[^\p{L}\d])/iu, exes: ['Taskmgr'], name: 'Task Manager' },
  { match: /(?:^|[^\p{L}\d])(?:руин[ау]|library\s*of\s*ruina)(?:$|[^\p{L}\d])/iu, exes: ['LibraryOfRuina'], name: 'Library Of Ruina' },
  { match: /(?:^|[^\p{L}\d])(?:дрим\s*сетап|my\s*dream\s*setup)(?:$|[^\p{L}\d])/iu, exes: ['MDS'], name: 'My Dream Setup' },
  { match: /(?:^|[^\p{L}\d])(?:раундс|rounds)(?:$|[^\p{L}\d])/iu, exes: ['Rounds'], name: 'ROUNDS' },
  { match: /(?:^|[^\p{L}\d])(?:аутбаунд|outbound)(?:$|[^\p{L}\d])/iu, exes: ['Outbound'], name: 'Outbound' },
  { match: /(?:^|[^\p{L}\d])(?:эйм\s*лаб|aim\s*lab)(?:$|[^\p{L}\d])/iu, exes: ['AimLab_tb', 'AimLab'], name: 'Aim Lab' },
  { match: /(?:^|[^\p{L}\d])(?:бонлаб|bonelab)(?:$|[^\p{L}\d])/iu, exes: ['BONELAB_Steam_Windows64'], name: 'BONELAB' },
  { match: /(?:^|[^\p{L}\d])(?:халф[а-я]*|half\s*life|хл2)(?:$|[^\p{L}\d])/iu, exes: ['hl2', 'hl'], name: 'Half-Life 2' },
  { match: /(?:^|[^\p{L}\d])(?:варфрейм[а-я]*|warframe)(?:$|[^\p{L}\d])/iu, exes: ['Warframe.x64', 'Warframe'], name: 'Warframe' },
  { match: /(?:^|[^\p{L}\d])(?:евро\s*трек|етс2|ets2)(?:$|[^\p{L}\d])/iu, exes: ['eurotrucks2'], name: 'Euro Truck Simulator 2' },
  { match: /(?:^|[^\p{L}\d])(?:стик\s*файт|stick\s*fight)(?:$|[^\p{L}\d])/iu, exes: ['StickFight'], name: 'Stick Fight' },
  { match: /(?:^|[^\p{L}\d])(?:втуб|vtube)(?:$|[^\p{L}\d])/iu, exes: ['VTube Studio'], name: 'VTube Studio' },
  { match: /(?:^|[^\p{L}\d])(?:волпейпер|wallpaper)(?:$|[^\p{L}\d])/iu, exes: ['wallpaper64', 'wallpaper32'], name: 'Wallpaper Engine' },
];

// Closes an application or game by name (supports Russian/English aliases, window titles, Steam games, and elevated fallback)
async function closeByName(wanted, { force = true } = {}) {
  const raw = String(wanted || '').trim();
  let displayName = raw;
  const candidateExes = new Set();
  const candidatePids = new Set();
  const titleTerms = new Set();

  const isGenericOrActive = !raw || raw.length < 2 || /^(?:это|окно|активное|активное\s+окно|this|active|window|текущее|текущее\s+окно|игру|игр[а-я]*|game|приложени[а-я]*|app|программ[а-я]*|всё|все|all)$/iu.test(raw);

  // 1. If generic or active is requested: get foreground window
  if (isGenericOrActive) {
    const fg = await getForegroundProcess();
    if (fg && fg.pid > 0 && !KEEP.has(fg.name.toLowerCase())) {
      displayName = fg.title || fg.name;
      candidateExes.add(fg.name);
      candidatePids.add(fg.pid);
    }
  }

  // 2. Check PROCESS_ALIASES
  for (const alias of PROCESS_ALIASES) {
    if (alias.match.test(raw)) {
      displayName = alias.name;
      for (const exe of alias.exes) candidateExes.add(exe);
      if (alias.titleHint) titleTerms.add(alias.titleHint);
      break;
    }
  }

  // 3. Check pcSearch catalog & discover game binaries in game directory (skip system/relative paths!)
  try {
    const pcSearch = require('./pc_search');
    const pcMatch = pcSearch.findGameOrApp(raw);
    if (pcMatch && (pcMatch.score >= 50 || candidateExes.size === 0)) {
      if (pcMatch.name && !isGenericOrActive) displayName = pcMatch.name;
      const exeCandidate = pcMatch.exePath || pcMatch.path || pcMatch.exeHint;
      if (exeCandidate && typeof exeCandidate === 'string' && exeCandidate.toLowerCase().endsWith('.exe')) {
        candidateExes.add(path.basename(exeCandidate, '.exe'));
      }
      const rawDir = pcMatch.gameDir || (exeCandidate && typeof exeCandidate === 'string' && path.isAbsolute(exeCandidate) ? path.dirname(exeCandidate) : '');
      const safeDir = rawDir && typeof rawDir === 'string' && path.isAbsolute(rawDir) ? path.normalize(rawDir) : '';
      const unsafeDirRe = /^[a-z]:\\$|[\\/](?:windows|system32|syswow64|capri-desktop|program files|program files \(x86\)|appdata)[\\/]?$/i;
      const SKIP_SCAN_EXES = new Set(['python', 'pythonw', 'cmd', 'powershell', 'conhost', 'node', 'capri', 'electron', 'unins000', 'crashpad_handler', 'unitycrashhandler64']);
      if (pcMatch.kind !== 'system' && safeDir && !unsafeDirRe.test(safeDir)) {
        const scan = (d, depth = 0) => {
          if (depth > 3 || !fs.existsSync(d)) return;
          try {
            for (const item of fs.readdirSync(d, { withFileTypes: true })) {
              const lower = item.name.toLowerCase();
              if (item.isDirectory() && !['addons', 'tools', 'webviewsupport', '.venv', 'venv', 'node_modules', '__pycache__', '.git'].includes(lower)) {
                scan(path.join(d, item.name), depth + 1);
              } else if (item.isFile() && lower.endsWith('.exe')) {
                const base = path.basename(item.name, '.exe');
                if (!SKIP_SCAN_EXES.has(base.toLowerCase())) {
                  candidateExes.add(base);
                }
              }
            }
          } catch {}
        };
        scan(safeDir);
      }
    }
  } catch {}

  // 3b. Persistent PC Index fuzzy fallback (catches misheard games/apps when closing!)
  if (candidateExes.size === 0 && raw.length >= 2 && !isGenericOrActive) {
    try {
      const pcIndex = require('./pc_index');
      const hit = pcIndex.findBest(raw, { prefer: 'app', minScore: 66 });
      if (hit) {
        if (hit.name) displayName = hit.name;
        if (hit.path && hit.path.toLowerCase().endsWith('.exe')) {
          candidateExes.add(path.basename(hit.path, '.exe'));
        }
        if (hit.name) titleTerms.add(hit.name.replace(/\s*\([^)]*\)\s*/g, '').trim());
        const scanDir = hit.gameDir || (hit.path && path.isAbsolute(hit.path) && hit.path.toLowerCase().endsWith('.exe') ? path.dirname(hit.path) : '');
        const unsafeDirRe = /^[a-z]:\\$|[\\/](?:windows|system32|syswow64|capri-desktop|program files|program files \(x86\)|appdata)[\\/]?$/i;
        const SKIP_SCAN = new Set(['python', 'pythonw', 'cmd', 'powershell', 'conhost', 'node', 'capri', 'electron', 'unins000', 'crashpad_handler', 'unitycrashhandler64']);
        if (scanDir && !unsafeDirRe.test(scanDir) && fs.existsSync(scanDir)) {
          try {
            for (const item of fs.readdirSync(scanDir, { withFileTypes: true })) {
              if (item.isFile() && item.name.toLowerCase().endsWith('.exe')) {
                const base = path.basename(item.name, '.exe');
                if (!SKIP_SCAN.has(base.toLowerCase())) candidateExes.add(base);
              }
            }
          } catch {}
        }
      }
    } catch {}
  }

  // 4. Check currently open GUI apps (by ProcessName, Description, or MainWindowTitle + RU translit hint)
  const app = await find(raw).catch(() => null);
  if (app) {
    if (app.process) candidateExes.add(app.process);
    if (app.name) candidateExes.add(app.name);
    if (app.ids && Array.isArray(app.ids)) {
      for (const pid of app.ids) candidatePids.add(pid);
    }
    if (app.label && !displayName) displayName = app.label;
  }

  // 5. Direct exe / translit hint if raw is provided
  if (raw.length >= 2 && !isGenericOrActive) {
    const cleanRaw = raw.replace(/\.exe$/i, '').trim();
    if (cleanRaw) {
      candidateExes.add(cleanRaw);
      const hint = RU_TO_EN_HINTS[simple(cleanRaw)];
      if (hint) candidateExes.add(hint);
      if (cleanRaw.length >= 3) titleTerms.add(cleanRaw);
    }
  }

  let killedCount = 0;

  // A) Kill by PID first (fastest and most direct)
  for (const pid of candidatePids) {
    try {
      const res = await new Promise((r) => exec(`taskkill /F /T /PID ${pid} 2>nul`, (err, stdout) => {
        r(!err || /SUCCESS|УСПЕХ/i.test(stdout || ''));
      }));
      if (res) killedCount++;
    } catch {}
  }

  // B) Kill by exact executable name via taskkill /F /T /IM
  for (const exe of candidateExes) {
    if (KEEP.has(exe.toLowerCase())) continue;
    try {
      const res = await new Promise((r) => exec(`taskkill /F /T /IM "${exe}.exe" 2>nul`, (err, stdout) => {
        r(!err || /SUCCESS|УСПЕХ/i.test(stdout || ''));
      }));
      if (res) killedCount++;
    } catch {}
  }

  // C) Check running processes via PowerShell (fuzzy ProcessName or MainWindowTitle) & detect any survivors (e.g. Admin apps)
  let survivors = [];
  if (candidateExes.size > 0 || titleTerms.size > 0 || candidatePids.size > 0) {
    const keepList = [...KEEP].map((k) => `'${k.toLowerCase()}'`).join(',');
    const conds = [];
    for (const e of candidateExes) {
      const esc = e.replace(/'/g, "''");
      conds.push(`$_.ProcessName -ieq '${esc}' -or $_.ProcessName -ilike '*${esc}*'`);
    }
    for (const t of titleTerms) {
      const esc = t.replace(/'/g, "''");
      conds.push(`($_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ilike '*${esc}*')`);
    }
    for (const pid of candidatePids) {
      conds.push(`$_.Id -eq ${pid}`);
    }
    const psScript = `
      $k = 0
      $surv = @()
      $keep = @(${keepList})
      $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Id -ne ${process.pid} -and $_.ProcessName.ToLower() -notin $keep -and (${conds.join(' -or ')})
      }
      foreach ($p in $procs) {
        try {
          Stop-Process -Id $p.Id -Force -ErrorAction Stop
          $k++
        } catch {
          $surv += "$($p.ProcessName)|$($p.Id)"
        }
      }
      [pscustomobject]@{ killed = $k; survivors = $surv } | ConvertTo-Json -Compress
    `.trim();
    try {
      const out = await powershell(psScript, 5000).catch(() => '');
      if (out) {
        const parsed = JSON.parse(out);
        killedCount += Number(parsed.killed) || 0;
        if (parsed.survivors) survivors = [].concat(parsed.survivors).filter(Boolean);
      }
    } catch {}
  }

  // C2) Elevated Admin fallback: if matching processes survived (Access Denied), kill with RunAs (timeout + cancel safe)
  let uacCancelled = false;
  if (survivors.length > 0) {
    const elevPids = [];
    const elevExes = new Set();
    for (const entry of survivors) {
      const [pname, pidStr] = String(entry).split('|');
      if (pname && !KEEP.has(pname.toLowerCase())) elevExes.add(pname);
      if (pidStr && /^\d+$/.test(pidStr)) elevPids.push(pidStr);
    }
    const cmds = [
      ...elevPids.map((id) => `taskkill /F /T /PID ${id}`),
      ...[...elevExes].map((name) => `taskkill /F /T /IM "${name}.exe"`),
    ];
    if (cmds.length > 0) {
      const elevRes = await runElevatedCmd(cmds.join(' & '));
      if (elevRes && elevRes.ok) killedCount += Math.max(1, survivors.length);
      else if (elevRes && elevRes.cancelled) uacCancelled = true;
    }
  }

  // D) FAIL-SAFE: Only if generic/active window was asked and nothing killed yet, check foreground window (with admin fallback)
  if (killedCount === 0 && isGenericOrActive && !uacCancelled) {
    const fg = await getForegroundProcess();
    if (fg && fg.pid > 0 && !KEEP.has(fg.name.toLowerCase())) {
      displayName = fg.title || fg.name;
      let res = await new Promise((r) => exec(`taskkill /F /T /PID ${fg.pid} 2>nul`, (err, stdout) => {
        r(!err || /SUCCESS|УСПЕХ/i.test(stdout || ''));
      }));
      if (!res) {
        const elevRes = await runElevatedCmd(`taskkill /F /T /PID ${fg.pid}`);
        if (elevRes && elevRes.ok) res = true;
        else if (elevRes && elevRes.cancelled) uacCancelled = true;
      }
      if (res) killedCount++;
    }
  }

  const ok = killedCount > 0;
  return {
    ok,
    cancelled: uacCancelled,
    name: displayName,
    killed: killedCount,
    error: ok ? null : (uacCancelled ? 'cancelled by user' : 'process not currently running'),
  };
}

// Closes it like its close button would; `force` ends it outright (unsaved work is lost).
// Resolves with what's left: { running } (true when it stayed open, or hid in the tray).
async function close(name, { force = false } = {}) {
  const direct = await closeByName(name, { force });
  if (direct.ok) return { running: false };

  const app = (await list()).find((a) => a.process === name);
  if (!app) return { running: false };
  const ids = app.ids.join(',');
  const out = await powershell(force
    ? `Stop-Process -Id ${ids} -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 600; `
      + `@(Get-Process -Id ${ids} -ErrorAction SilentlyContinue).Count`
    : `foreach ($p in @(Get-Process -Id ${ids} -ErrorAction SilentlyContinue)) { [void]$p.CloseMainWindow() }; `
      + 'Start-Sleep -Milliseconds 2500; '
      + `@(Get-Process -Name '${name.replace(/'/g, "''")}' -ErrorAction SilentlyContinue).Count`);
  return { running: Number(out) > 0 };
}

module.exports = { list, find, close, closeByName, powershell };
