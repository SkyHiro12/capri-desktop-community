'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { app, shell } = require('electron');
const { powershell } = require('./apps');
const games = require('./games');
const pcSearch = require('./pc_search');
const pcIndex = require('./pc_index');

const WIN = process.platform === 'win32';
const SKIP = /uninstall|déinstaller|desinstalar|deinstall|readme|documentation|release notes|support center|website|manual/i;
const STEAM_SKIP = /redistributable|dedicated server|steamworks/i;
const FILLER = new Set(['player', 'launcher', 'app', 'the', 'for', 'windows', 'desktop', 'client', 'x64', 'x86', 'beta', 'music', 'media', 'audio', 'video']);
const CACHE_MS = 60 * 1000; // 1 minute cache for fast scanning

let cache = null; // { at, items }

const plain = (text) => String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
const words = (text) => plain(text).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);

// Popular / system tools bilingual mapping
const SYSTEM_APPS = [
  { names: ['калькулятор', 'calc', 'calculator'], cmd: 'calc.exe', name: 'Calculator' },
  { names: ['блокнот', 'notepad'], cmd: 'notepad.exe', name: 'Notepad' },
  { names: ['диспетчер задач', 'task manager', 'taskmgr', 'таск менеджер', 'диспетчер'], cmd: 'taskmgr.exe', name: 'Task Manager' },
  { names: ['проводник', 'explorer', 'мой компьютер', 'этот компьютер'], cmd: 'explorer.exe', name: 'File Explorer' },
  { names: ['терминал', 'powershell', 'cmd', 'командная строка', 'консоль'], cmd: 'powershell.exe', name: 'Terminal' },
  { names: ['панель управления', 'control panel'], cmd: 'control.exe', name: 'Control Panel' },
  { names: ['настройки', 'параметры', 'settings', 'параметры windows'], uri: 'ms-settings:', name: 'Settings' },
  { names: ['стим', 'steam'], uri: 'steam://', name: 'Steam' },
  { names: ['дискорд', 'discord'], uri: 'discord:', name: 'Discord' },
  { names: ['спотифай', 'spotify'], uri: 'spotify:', name: 'Spotify' },
  { names: ['paint', 'пейнт', 'рисовалка'], cmd: 'mspaint.exe', name: 'Paint' },
  { names: ['ножницы', 'сниппинг', 'snipping tool'], cmd: 'snippingtool.exe', name: 'Snipping Tool' },
];

const KNOWN_SITES = {
  youtube: 'https://www.youtube.com',
  ютуб: 'https://www.youtube.com',
  ютубчик: 'https://www.youtube.com',
  ютубе: 'https://www.youtube.com',
  ютуби: 'https://www.youtube.com',
  google: 'https://www.google.com',
  гугл: 'https://www.google.com',
  twitch: 'https://www.twitch.tv',
  твич: 'https://www.twitch.tv',
  vk: 'https://vk.com',
  вк: 'https://vk.com',
  вконтакте: 'https://vk.com',
  yandex: 'https://ya.ru',
  яндекс: 'https://ya.ru',
  reddit: 'https://www.reddit.com',
  реддит: 'https://www.reddit.com',
  github: 'https://github.com',
  гитхаб: 'https://github.com',
  chatgpt: 'https://chatgpt.com',
  чатгпт: 'https://chatgpt.com',
  wikipedia: 'https://www.wikipedia.org',
  википедия: 'https://www.wikipedia.org',
  вики: 'https://www.wikipedia.org',
};

// Folders by Russian and English names
const FOLDERS = [
  ['explorer', /explorateur|file explorer|\bexplorer\b|ce pc|this pc|explorador|проводник/i],
  ['recycle', /corbeille|recycle bin|\btrash\b|papelera|lixeira|корзин/i],
  ['downloads', /t[ée]l[ée]chargements?|downloads?|descargas|transfer[êe]ncias|загрузк/i],
  ['desktop', /\bbureau\b|\bdesktop\b|escritorio|[áa]rea de trabalho|рабоч\S* стол/i],
  ['documents', /\bdocuments?\b|documentos|документ/i],
  ['pictures', /\bimages\b|\bphotos\b|\bpictures\b|im[áa]genes|\bfotos\b|imagens|изображени|фото/i],
  ['music', /dossier (de )?musique|music folder|carpeta de m[úu]sica|pasta de m[úu]sica|папк\S* (с )?музык/i],
  ['videos', /\bvid[ée]os\b|v[íi]deos|видео/i],
];

function knownFolder(text) {
  const hit = FOLDERS.find(([, re]) => re.test(text));
  return hit ? { name: hit[0], kind: 'known', id: hit[0] } : null;
}

function openKnown(id) {
  if (id === 'explorer') return spawn('explorer.exe', [], { detached: true, stdio: 'ignore' }).on('error', () => { }).unref();
  if (id === 'recycle') return spawn('explorer.exe', ['shell:RecycleBinFolder'], { detached: true, stdio: 'ignore' }).on('error', () => { }).unref();
  return shell.openPath(app.getPath(id));
}

function steamRoot() {
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { windowsHide: true, timeout: 5000 }, (err, out) => {
      const found = !err && /SteamPath\s+REG_SZ\s+(.+)/.exec(String(out))?.[1].trim();
      resolve(found ? path.normalize(found) : null);
    });
  });
}

// Steam games across all library folders
function steamGames(root) {
  const libraries = new Set();
  if (root && fs.existsSync(root)) libraries.add(path.normalize(root));

  // Common library defaults
  for (const fallback of ['D:\\SteamLibrary', 'C:\\Program Files (x86)\\Steam', 'C:\\Steam', 'D:\\Steam']) {
    if (fs.existsSync(fallback)) libraries.add(path.normalize(fallback));
  }

  // Parse libraryfolders.vdf
  for (const lib of [...libraries]) {
    const vdfPath = path.join(lib, 'steamapps', 'libraryfolders.vdf');
    if (fs.existsSync(vdfPath)) {
      try {
        const vdf = fs.readFileSync(vdfPath, 'utf8');
        for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) {
          const p = path.normalize(m[1].replace(/\\\\/g, '\\'));
          if (fs.existsSync(p)) libraries.add(p);
        }
      } catch { }
    }
  }

  const result = [];
  for (const library of libraries) {
    const steamapps = path.join(library, 'steamapps');
    let files = [];
    try {
      files = fs.readdirSync(steamapps).filter((f) => /^appmanifest_\d+\.acf$/.test(f));
    } catch {
      continue;
    }
    for (const file of files) {
      try {
        const acf = fs.readFileSync(path.join(steamapps, file), 'utf8');
        const id = /"appid"\s+"(\d+)"/.exec(acf)?.[1];
        const name = /"name"\s+"([^"]+)"/.exec(acf)?.[1];
        if (id && name && !STEAM_SKIP.test(name)) {
          result.push({ name, kind: 'steam', id });
        }
      } catch { }
    }
  }
  return result;
}

// Epic games
function epicGames() {
  const dir = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.item'));
  } catch {
    return [];
  }
  const result = [];
  for (const file of files) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (m.bIsIncompleteInstall || m.CatalogNamespace === 'ue' || !m.DisplayName || !m.AppName) continue;
      result.push({ name: m.DisplayName, kind: 'epic', id: `${m.CatalogNamespace}:${m.CatalogItemId}:${m.AppName}` });
    } catch { }
  }
  return result;
}

// Start menu shortcuts (.lnk)
function startMenuShortcuts() {
  const dirs = [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft\\Windows\\Start Menu\\Programs'),
    path.join(os.homedir(), 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs'),
    app.getPath('desktop'),
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop')
  ];
  const items = [];
  function scan(dir) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) scan(full);
        else if (/\.(lnk|url)$/i.test(e.name)) {
          const baseName = e.name.replace(/\.(lnk|url)$/i, '');
          if (!SKIP.test(baseName)) {
            items.push({ name: baseName, kind: 'shortcut', id: full });
          }
        }
      }
    } catch { }
  }
  dirs.forEach(scan);
  return items;
}

// Installed games folders (e.g. D:\Games, C:\Games, D:\SteamLibrary\steamapps\common)
function gameFolders() {
  const roots = [
    'D:\\Games',
    'C:\\Games',
    'D:\\Игры',
    'C:\\Игры',
    'D:\\SteamLibrary\\steamapps\\common',
    'C:\\Program Files (x86)\\Steam\\steamapps\\common',
    path.join(os.homedir(), 'AppData\\Local\\Programs')
  ];
  const items = [];
  const EXCLUDE_EXES = /unins|crash|setup|patch|redist|reporter|helper|update|config|unitycrash/i;

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const dirPath = path.join(root, e.name);
        let exes = [];
        try {
          exes = fs.readdirSync(dirPath).filter((f) => f.toLowerCase().endsWith('.exe') && !EXCLUDE_EXES.test(f));
          if (exes.length === 0) {
            const subs = fs.readdirSync(dirPath, { withFileTypes: true });
            for (const s of subs) {
              if (s.isDirectory() && !/redist|_redist|cache|save/i.test(s.name)) {
                const subPath = path.join(dirPath, s.name);
                const subExes = fs.readdirSync(subPath).filter((f) => f.toLowerCase().endsWith('.exe') && !EXCLUDE_EXES.test(f));
                for (const se of subExes) exes.push(path.join(s.name, se));
              }
            }
          }
        } catch { }

        if (exes.length > 0) {
          const bestExe = exes.find((x) => plain(x).includes(plain(e.name))) || exes[0];
          items.push({ name: e.name, kind: 'gameExe', id: path.join(dirPath, bestExe), dir: dirPath });
        } else {
          items.push({ name: e.name, kind: 'folder', id: dirPath });
        }
      }
    } catch { }
  }
  return items;
}

// Desktop files and folders
function desktopItems() {
  const dirs = [app.getPath('desktop'), path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop')];
  const items = [];
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || /^desktop\.ini$/i.test(e.name)) continue;
      const folder = e.isDirectory();
      if (folder) {
        items.push({ name: e.name, kind: 'folder', id: path.join(dir, e.name) });
      }
    }
  }
  return items;
}

// Everything Capri can open: games, apps, shortcuts, desktop files
async function launchables() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.items;
  if (!WIN) return [];

  const items = [];
  const seen = new Set();
  const add = (item) => {
    const key = `${item.kind}:${words(item.name).join(' ')}`;
    if (!item.name || seen.has(key) || SKIP.test(item.name)) return;
    seen.add(key);
    items.push(item);
  };

  // 1) Steam & Epic games
  const root = await steamRoot();
  for (const g of steamGames(root)) add(g);
  for (const g of epicGames()) add(g);

  // 2) Custom / non-Steam games in D:\Games, C:\Games
  for (const g of gameFolders()) add(g);

  // 3) Start Menu shortcuts & Desktop
  for (const s of startMenuShortcuts()) add(s);
  for (const d of desktopItems()) add(d);

  // 4) Windows Get-StartApps (UWP Store apps)
  const out = await powershell('Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress', 30000).catch(() => null);
  for (const { Name, AppID } of [].concat(out ? JSON.parse(out) : [])) {
    if (Name && AppID && !/^https?:/i.test(AppID)) {
      add({ name: Name, kind: 'app', id: AppID });
    }
  }

  cache = { at: Date.now(), items };
  return items;
}

// Matching logic
function match(items, text) {
  const norm = plain(text);
  const said = new Set(words(text));
  const joined = words(text).join('');
  let best = null;

  for (const item of items) {
    const itemNorm = plain(item.name);
    if (norm === itemNorm) {
      return item;
    }
    if (norm.length >= 3 && itemNorm.includes(norm)) {
      // Loose substring match: only for applications/shortcuts, NEVER for desktop loose files
      if (item.kind !== 'file') {
        return item;
      }
    }
    const all = words(item.name);
    const key = all.filter((w) => !FILLER.has(w));
    if (!key.length) key.push(...all);
    if (!key.length) continue;

    const hits = key.filter((w) => said.has(w) || (w.length >= 4 && joined.includes(w)) || (norm.length >= 4 && w.includes(norm)));
    if (!hits.length) continue;
    const rank = (hits.length / key.length) * 10 + hits.join('').length / 10;
    if (!best || rank > best.rank) best = { item, rank };
  }
  return best?.item || null;
}

// Transliterate / Russian alias map for popular games & apps
const RUS_ALIASES = [
  { re: /\b(?:апекс|apex)\b/iu, target: 'Apex Legends' },
  { re: /\b(?:бимка|бим\s*н\s*джи|beamng)\b/iu, target: 'BeamNG.drive' },
  { re: /\b(?:халфа|халф\s*лайф|half\s*life)\b/iu, target: 'Half-Life' },
  { re: /\b(?:дбд|dead\s*by\s*daylight)\b/iu, target: 'Dead by Daylight' },
  { re: /\b(?:руин[ау]|library\s*of\s*ruina)\b/iu, target: 'Library Of Ruina' },
  { re: /\b(?:дрим\s*сетап|my\s*dream\s*setup)\b/iu, target: 'My Dream Setup' },
  { re: /\b(?:аутбаунд|outbound)\b/iu, target: 'Outbound' },
  { re: /\b(?:телеграм|телег[ау]|тг|telegram)\b/iu, target: 'Telegram' },
  { re: /\b(?:дискорд|дс|discord)\b/iu, target: 'Discord' },
  { re: /\b(?:стим|steam)\b/iu, target: 'Steam' },
  { re: /\b(?:спотифай|спотик|spotify)\b/iu, target: 'Spotify' },
  { re: /\b(?:хром|chrome|гугл)\b/iu, target: 'Chrome' },
  { re: /\b(?:фаерфокс|лиса|firefox)\b/iu, target: 'Firefox' },
  { re: /\b(?:яндекс|yandex)\b/iu, target: 'Yandex' },
  { re: /\b(?:гидра|hydra)\b/iu, target: 'Hydra' },
  { re: /\b(?:аудишн|audition)\b/iu, target: 'Audition' },
  { re: /\b(?:дедлок|дэдлок|дед\s*лок|deadlock)\b/iu, target: 'Deadlock' },
  { re: /\b(?:дота|доту|доте|дотой|дотка|дотку|дота\s*2|дота2|dota|dota\s*2)\b/iu, target: 'Dota 2' },
];

// Rich Game Dictionary: PC games (Steam & standalone) with Russian slang, English names, and direct launchers
const GAME_DICTIONARY = [
  {
    name: 'Deadlock',
    steamId: '1422450',
    aliases: [
      'дедлок', 'дедлока', 'дедлоку', 'дэдлок', 'дед лок', 'дэд лок', 'deadlock', 'dead lock'
    ],
    fallbackExes: [
            'C:\\Steam\\steamapps\\common\\Deadlock\\game\\bin\\win64\\deadlock.exe'
    ]
  },
  {
    name: 'Dota 2',
    steamId: '570',
    aliases: [
      'дота', 'доту', 'доте', 'дотой', 'дотка', 'дотку', 'дота 2', 'дота2', 'дота 2 бета', 'dota', 'dota 2', 'dota2'
    ],
    fallbackExes: [
            'C:\\Steam\\steamapps\\common\\dota 2 beta\\game\\bin\\win64\\dota2.exe'
    ]
  },
  {
    name: 'BeamNG.drive',
    steamId: '284160',
    aliases: [
      'бимка', 'бимку', 'бимке', 'бимкой', 'бименджи', 'бим эн джи', 'биминджи',
      'бим', 'бимнга', 'бимнжи', 'бим драйв', 'beamng', 'beamng drive', 'beam ng',
      'beam ng drive', 'beam'
    ],
    fallbackExes: [
      'D:\\SteamLibrary\\steamapps\\common\\BeamNG.drive\\BeamNG.drive.x64.exe'
    ]
  },
  {
    name: 'Apex Legends',
    steamId: '1172470',
    aliases: [
      'апекс', 'апекса', 'апексу', 'апекс легендс', 'эйпекс', 'эпекс', 'апикс',
      'apex', 'apex legends', 'apex legend'
    ]
  },
  {
    name: 'Dead by Daylight',
    steamId: '381210',
    aliases: [
      'дбд', 'дед бай дейлайт', 'дэд бай дэйлайт', 'дед бай дэйлайт', 'дэд бай дэй лайт',
      'дэбэдэ', 'dbd', 'dead by daylight', 'dead daylight'
    ]
  },
  {
    name: 'Half-Life 2',
    steamId: '220',
    aliases: [
      'халфа', 'халфу', 'халфе', 'халфой', 'халф лайф', 'халфлайф', 'халф лайф 2',
      'хл2', 'хл', 'half-life', 'half life', 'half life 2', 'hl2', 'hl'
    ]
  },
  {
    name: 'Library Of Ruina',
    aliases: [
      'руина', 'руину', 'руине', 'руиной', 'либрари оф руина', 'библиотека руин',
      'лайбрари оф руина', 'руин', 'library of ruina', 'ruina', 'library ruina'
    ],
    fallbackExes: [
      'D:\\Games\\Library Of Ruina\\LibraryOfRuina.exe'
    ]
  },
  {
    name: 'My Dream Setup',
    aliases: [
      'май дрим сетап', 'дрим сетап', 'сетап', 'сетапа', 'дримсетап', 'май дрим',
      'my dream setup', 'dream setup'
    ],
    fallbackExes: [
      'D:\\Games\\My Dream Setup\\MDS\\MDS.exe'
    ]
  },
  {
    name: 'ROUNDS',
    steamId: '1557740',
    aliases: [
      'раундс', 'роундс', 'раунд', 'раундз', 'rounds', 'round'
    ],
    fallbackExes: [
      'C:\\Games\\ROUNDS.v1.1.1\\ROUNDS.v1.1.1\\Rounds.exe',
      'D:\\SteamLibrary\\steamapps\\common\\ROUNDS\\Rounds.exe'
    ]
  },
  {
    name: 'Outbound',
    aliases: [
      'аутбаунд', 'отбаунд', 'аут баунд', 'outbound'
    ],
    fallbackExes: [
      'C:\\Games\\Outbound\\Outbound.exe'
    ]
  },
  {
    name: 'Euro Truck Simulator 2',
    steamId: '227300',
    aliases: [
      'евро трек', 'евротрек', 'евротрак', 'етс2', 'етс 2', 'етс', 'траки',
      'дальнобойщики', 'евро трек симулятор', 'euro truck', 'euro truck simulator',
      'euro truck simulator 2', 'ets2', 'ets 2', 'truck simulator'
    ]
  },
  {
    name: 'Warframe',
    steamId: '230410',
    aliases: [
      'варфрейм', 'варф', 'варфрейма', 'warframe'
    ]
  },
  {
    name: 'Stick Fight: The Game',
    steamId: '674940',
    aliases: [
      'стик файт', 'стикфайт', 'стик мен', 'человечки', 'stick fight', 'stick fight the game'
    ]
  },
  {
    name: 'MECCHA CHAMELEON',
    aliases: [
      'хамелеон', 'меха хамелеон', 'мекка хамелеон', 'meccha chameleon', 'chameleon', 'penguin hotel'
    ],
    fallbackExes: [
      'C:\\Games\\MECCHA CHAMELEON\\PenguinHotel.exe'
    ]
  },
  {
    name: 'GERONIMO',
    aliases: [
      'джеронимо', 'геронимо', 'geronimo'
    ]
  },
  {
    name: 'Wallpaper Engine',
    steamId: '431960',
    aliases: [
      'обои', 'живые обои', 'волпейпер', 'волпейпер энджин', 'валпейпер',
      'wallpaper engine', 'wallpaper'
    ],
    fallbackExes: [
      'D:\\SteamLibrary\\steamapps\\common\\wallpaper_engine\\wallpaper64.exe'
    ]
  },
  {
    name: 'VTube Studio',
    steamId: '1325860',
    aliases: [
      'втуб', 'втуб студио', 'втубер', 'vtube', 'vtube studio'
    ]
  },
  {
    name: 'Driver4VR',
    steamId: '751440',
    aliases: [
      'драйвер вр', 'драйвер 4 вр', 'driver4vr', 'driver 4 vr'
    ]
  }
];

function findGameFromDictionary(text) {
  const norm = plain(text);
  if (!norm) return null;
  for (const entry of GAME_DICTIONARY) {
    for (const alias of entry.aliases) {
      const aliasNorm = plain(alias);
      const escaped = aliasNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp('(^|[^\\p{L}\\d])' + escaped + '($|[^\\p{L}\\d])', 'iu');
      if (re.test(text) || norm === aliasNorm || norm.includes(aliasNorm)) {
        if (entry.steamId) {
          return { name: entry.name, kind: 'steam', id: entry.steamId, steamId: entry.steamId, appid: entry.steamId };
        }
        if (entry.fallbackExes) {
          for (const exe of entry.fallbackExes) {
            if (fs.existsSync(exe)) {
              return { name: entry.name, kind: 'gameExe', id: exe, dir: path.dirname(exe) };
            }
          }
        }
        return { name: entry.name, kind: 'customGame', id: entry.name };
      }
    }
  }
  return null;
}

// Clean text for finding (supports both Russian and English command verbs)
function cleanQuery(text) {
  return String(text || '')
    .replace(/^(?:эй\s+|хей\s+|hey\s+)?(?:капри|капли|камри|каприз|капричка|capri)[,:\s]*/giu, '')
    .replace(/^(?:знаешь\s+что|слушай|кстати|а\s+ну-ка|ну-ка|нука)[,\s]*/giu, '')
    .replace(/^(?:please,?\s*)?(?:can you\s+)?(?:open|launch|play|start|run|show me|show)\s+(?:me\s+)?(?:the\s+)?(?:game\s+|app\s+|application\s+|folder\s+|directory\s+|drive\s+|disk\s+|site\s+|website\s+)?/giu, '')
    .replace(/^(?:пожалуйста,?\s*)?(?:откр[ыо][а-я]*|запуст[а-я]*|заплест[а-я]*|включ[а-я]*|вруб[а-я]*|погон[а-я]*|покаж[а-я]*|сыгра[а-я]*(?:\s+в)?|поигра[а-я]*(?:\s+в)?|го\s+в|давай(?:\s+в)?)\s+(?:мне\s+)?(?:пожалуйста\s+|плиз\s+)?(?:папку\s+|папка\s+|игру\s+|игрушка\s+|приложение\s+|программу\s+|диск\s+|сайт\s+|страниц[а-я]*\s+)?/giu, '')
    .replace(/[?.!,]+$/, '')
    .replace(/\s+(?:пожалуйста|плиз)$/giu, '')
    .trim();
}

// Resolve app from Windows Registry App Paths (HKLM & HKCU)
function findAppFromRegistry(query) {
  if (!query || query.length < 2) return null;
  const q = plain(query);
  const hives = [
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths'
  ];
  for (const hive of hives) {
    try {
      const out = execSync(`reg query "${hive}"`, { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] });
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith(hive));
      for (const line of lines) {
        const subkey = path.basename(line);
        const nameWithoutExt = plain(subkey.replace(/\.(exe|dll)$/i, ''));
        if (nameWithoutExt === q || nameWithoutExt.startsWith(q) || (q.length >= 3 && nameWithoutExt.includes(q))) {
          try {
            const detail = execSync(`reg query "${line}" /ve`, { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
            const m = /REG_SZ\s+(.+)$/im.exec(detail);
            if (m && m[1]) {
              const target = m[1].trim().replace(/^["']|["']$/g, '');
              if (fs.existsSync(target)) {
                return { name: path.basename(target, path.extname(target)), kind: 'exe', path: target, id: target, dir: path.dirname(target) };
              }
            }
          } catch { }
        }
      }
    } catch { }
  }
  return null;
}

// Find binary on system PATH via where.exe
function findExecutableOnPath(query) {
  if (!query || query.length < 2) return null;
  const q = query.trim().replace(/[;&|`$"\\]/g, '');
  try {
    const out = execSync(`where.exe "${q}" 2>nul || where.exe "${q}.exe" 2>nul`, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && fs.existsSync(l));
    if (lines.length > 0) {
      const first = lines[0];
      return { name: path.basename(first, path.extname(first)), kind: 'exe', path: first, id: first, dir: path.dirname(first) };
    }
  } catch { }
  return null;
}

// Find executable in common program installations
function findExeInProgramDirs(query) {
  if (!query || query.length < 2) return null;
  const q = plain(query);
  const dirs = [
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    path.join(os.homedir(), 'AppData\\Local\\Programs'),
    'D:\\Games',
    'C:\\Games'
  ];
  for (const root of dirs) {
    if (!fs.existsSync(root)) continue;
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const normDir = plain(e.name);
        if (normDir === q || normDir.includes(q) || (q.length >= 4 && q.includes(normDir))) {
          const fullDir = path.join(root, e.name);
          const files = fs.readdirSync(fullDir);
          const exes = files.filter((f) => f.toLowerCase().endsWith('.exe') && !SKIP.test(f));
          if (exes.length > 0) {
            const best = exes.find((x) => plain(x).includes(q)) || exes[0];
            const fullExe = path.join(fullDir, best);
            return { name: e.name, kind: 'exe', path: fullExe, id: fullExe, dir: fullDir };
          }
        }
      }
    } catch { }
  }
  return null;
}

// What you asked to open: Game dictionary, System tool, Drive, Folder, App, Desktop item
async function find(text) {
  const rawText = String(text || '').trim();
  const cleaned = cleanQuery(rawText);
  const norm = plain(cleaned || rawText);

  // 1) YouTube & YouTube Music (Strictly prioritized: never falls through to local screenshots or folders!)
  const isYouTubeQuery = /(?:^|[^\p{L}\d])(?:ютуб|ютубе|ютуби|ютубчик|youtube)(?:[^\p{L}\d]|$)/iu.test(rawText) ||
    /(?:^|[^\p{L}\d])(?:ютуб|ютубе|ютуби|ютубчик|youtube)(?:[^\p{L}\d]|$)/iu.test(cleaned);
  if (isYouTubeQuery) {
    const isMusic = /(?:рэп|рэпчик|рок|фонк|песн|музык|трек|клип|видео|ролик|song|music|track)/iu.test(rawText);
    let song = rawText
      .replace(/(?:эй\s+|хей\s+|hey\s+)?(?:капри|capri)[,:\s]*/giu, '')
      .replace(/(?:откр[ыо][йть]*|запуст[иь]*|включи|вруби|поставь|поиграй|сыграй|play|open|launch|найди|поищи|search)/giu, '')
      .replace(/(?:на\s+)?(?:ютуб[а-я]*|youtube)/giu, '')
      .replace(/^(?:пожалуйста|плиз)[,\s]*/giu, '')
      .trim();
    if (isMusic || song.length >= 2) {
      return { name: song || 'рэпчик', kind: 'youtube', song: song || 'рэпчик' };
    }
    return { name: 'YouTube', kind: 'site', url: 'https://www.youtube.com', id: 'https://www.youtube.com' };
  }

  // 2) Known websites (twitch, vk, reddit, github, google, yandex, chatgpt, etc.)
  for (const [key, url] of Object.entries(KNOWN_SITES)) {
    const re = new RegExp(`(^|[^\\p{L}\\d])${key}([^\\p{L}\\d]|$)`, 'iu');
    if (re.test(norm) || re.test(rawText)) {
      return { name: key.toUpperCase(), kind: 'site', url, id: url };
    }
  }

  // 4) Drive letters: "диск d", "диск c", "d:", "c:", "диск д", "диск с"
  const driveMatch = /(?:диск\s+)?\b([a-zA-Z])(?::|\\|\/)?$/iu.exec(norm) ||
    /(?:диск\s+)([сcdDeEд])/iu.exec(rawText);
  if (driveMatch) {
    let letter = driveMatch[1].toUpperCase();
    if (letter === 'С') letter = 'C';
    if (letter === 'Д') letter = 'D';
    const drivePath = `${letter}:\\`;
    if (fs.existsSync(drivePath)) {
      return { name: `Drive ${letter}`, kind: 'folder', id: drivePath };
    }
  }

  // 5) Explicit Game Dictionary match (Russian slang, phonetics, English titles, Steam & standalone)
  const dictGame = findGameFromDictionary(cleaned) || findGameFromDictionary(rawText);
  if (dictGame) return dictGame;

  // 6) Deep PC Game & App Catalog resolver (Steam on all 5 disks C/D/E/W/X, standalone, shortcuts, system apps)
  const foundPc = pcSearch.findGameOrApp(cleaned || rawText);
  if (foundPc && foundPc.score >= 50) {
    const it = foundPc.item || foundPc;
    const kind = it.kind || it.type;
    if (kind === 'system') {
      return { name: it.name, kind: 'system', cmd: it.cmd || it.path || it.exePath, uri: it.uri, id: it.name };
    }
    if (kind === 'steam') {
      return { name: it.name, kind: 'steam', appid: it.appid, id: String(it.appid), path: it.path || it.exe };
    }
    if (kind === 'shortcut') {
      return { name: it.name, kind: 'shortcut', path: it.path || it.targetPath || it.exe, id: it.path || it.targetPath || it.exe };
    }
    if (kind === 'game' || kind === 'app' || kind === 'exe' || kind === 'gameExe') {
      return { name: it.name, kind: 'exe', path: it.path || it.exe || it.exePath, id: it.path || it.exe || it.exePath };
    }
    if (kind === 'dir' || kind === 'folder') {
      return { name: it.name, kind: 'folder', path: it.path, id: it.path };
    }
  }

  // 7) Windows Registry App Paths (finds Chrome, VLC, Code, Audition, Excel, etc.)
  const regApp = findAppFromRegistry(cleaned) || findAppFromRegistry(rawText);
  if (regApp) return regApp;

  // 8) System PATH binaries (where.exe)
  const pathExe = findExecutableOnPath(cleaned) || findExecutableOnPath(rawText);
  if (pathExe) return pathExe;

  // 9) System tools (Calculator, Notepad, Task Manager, Settings, etc.)
  for (const sys of SYSTEM_APPS) {
    if (sys.names.some((n) => norm.includes(plain(n)))) {
      return { name: sys.name, kind: 'system', cmd: sys.cmd, uri: sys.uri, id: sys.name };
    }
  }

  // 10) Russian alias match
  for (const alias of RUS_ALIASES) {
    if (alias.re.test(rawText)) {
      const items = await launchables();
      const hit = match(items, alias.target);
      if (hit) return hit;
    }
  }

  // 11) Custom configured games from games.json
  const configured = games.loadGames();
  for (const g of configured) {
    if (g.aliases?.some((a) => norm.includes(plain(a))) || norm.includes(plain(g.name))) {
      return { name: g.name, kind: 'customGame', id: g.id, raw: g };
    }
  }

  // 12) Match across all launchables (Steam, Epic, Game Folders, Start Menu shortcuts)
  const allItems = await launchables();
  const directMatch = match(allItems, cleaned) || match(allItems, rawText);
  if (directMatch) return directMatch;

  // 13) Known folders & explicit folder search (with PC index phonetic fuzzy fallback!)
  const isFolderRequest = /папк[а-я]*|folder|директори[а-я]*|каталог/iu.test(rawText) || knownFolder(rawText);
  if (isFolderRequest) {
    const kFolder = knownFolder(rawText) || knownFolder(cleaned);
    if (kFolder) return kFolder;

    const folderQuery = cleaned.replace(/^(?:папк[а-я]*|folder|директори[а-я]*|каталог)\s+/iu, '').trim() || cleaned;
    const idxFolder = pcIndex.findBest(folderQuery, { prefer: 'folder', minScore: 62 });
    if (idxFolder && idxFolder.path && fs.existsSync(idxFolder.path)) {
      return { name: idxFolder.name, kind: 'folder', id: idxFolder.path, path: idxFolder.path };
    }

    const searchRoots = [
      'D:\\Games',
      'C:\\Games',
      'D:\\',
      'C:\\',
            'E:\\',
      app.getPath('downloads'),
      app.getPath('documents'),
      app.getPath('desktop'),
      os.homedir(),
    ];
    for (const r of searchRoots) {
      if (!fs.existsSync(r)) continue;
      const targetDir = path.join(r, folderQuery);
      if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()) {
        return { name: folderQuery, kind: 'folder', id: targetDir };
      }
      try {
        const sub = fs.readdirSync(r, { withFileTypes: true });
        for (const s of sub) {
          if (s.isDirectory() && plain(s.name).includes(plain(folderQuery))) {
            return { name: s.name, kind: 'folder', id: path.join(r, s.name) };
          }
        }
      } catch { }
    }
  }

  // 14) Persistent PC Index fuzzy fallback (catches misheard games, apps, shortcuts, and folders across all drives!)
  if (cleaned && cleaned.length >= 2) {
    const fuzzyHit = pcIndex.findBest(cleaned, { prefer: isFolderRequest ? 'folder' : 'any', minScore: 66 });
    if (fuzzyHit) {
      if (fuzzyHit.kind === 'steam') {
        return { name: fuzzyHit.name, kind: 'steam', appid: fuzzyHit.appid, id: String(fuzzyHit.appid) };
      }
      if (fuzzyHit.kind === 'folder' && fuzzyHit.path && fs.existsSync(fuzzyHit.path)) {
        return { name: fuzzyHit.name, kind: 'folder', id: fuzzyHit.path, path: fuzzyHit.path };
      }
      if (fuzzyHit.path && fs.existsSync(fuzzyHit.path)) {
        return { name: fuzzyHit.name, kind: fuzzyHit.kind, id: fuzzyHit.path, path: fuzzyHit.path };
      }
    }
  }

  // 15) Explicit file search ONLY if user requested a file
  if (/файл[а-я]*|картинк|документ|pdf/iu.test(rawText)) {
    const matchedPath = pcSearch.findPath(cleaned || rawText, { launchable: true });
    if (matchedPath && fs.existsSync(matchedPath)) {
      const isDir = fs.statSync(matchedPath).isDirectory();
      return { name: path.basename(matchedPath), kind: isDir ? 'folder' : 'file', id: matchedPath, path: matchedPath };
    }
  }

  // 16) Quick executable scan in Program Files / AppData (NO blind broken `start "" "garbled"` fallback!)
  if (cleaned && cleaned.length >= 2 && !isFolderRequest) {
    const quickExe = findExeInProgramDirs(cleaned);
    if (quickExe) return quickExe;
  }

  return null;
}

// Opens the item
async function launch(opts = {}) {
  const { kind, id, raw, cmd, uri, path: optPath } = opts;
  const targetPath = optPath || id;
  if (kind === 'site') {
    const url = opts.url || opts.id || targetPath;
    try {
      spawn('powershell.exe', ['-NoProfile', '-Command', `Start-Process "${url.replace(/"/g, '`"')}"`], { detached: true, stdio: 'ignore' }).unref();
    } catch { }
    try {
      await shell.openExternal(url);
    } catch { }
    return undefined;
  }
  if (kind === 'youtube') {
    await youtube(opts.song || opts.name);
    return undefined;
  }
  if (uri) {
    await shell.openExternal(uri);
    return undefined;
  }
  if (cmd) {
    spawn(cmd, [], { detached: true, shell: true, stdio: 'ignore' }).unref();
    return undefined;
  }

  if (kind === 'system') {
    if (cmd) spawn(cmd, [], { detached: true, shell: true, stdio: 'ignore' }).unref();
    else if (uri) await shell.openExternal(uri);
    return undefined;
  }

  if (kind === 'customGame') {
    const item = raw || games.loadGames().find((i) => i.id === id);
    if (!item) throw new Error('game not found');
    games.launchGame(item);
    return undefined;
  }

  if (kind === 'known') {
    await openKnown(id);
    return undefined;
  }

  if (kind === 'steam') {
    const steamId = opts.appid || opts.steamId || id;
    const steamUrl = `steam://rungameid/${steamId}`;
    // Launch once cleanly via shell.openExternal (avoid spawning 4 duplicate launchers)
    try {
      await Promise.race([
        shell.openExternal(steamUrl),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
      return undefined;
    } catch { }
    const steamExe = ['C:\\Steam\\steam.exe', 'C:\\Program Files (x86)\\Steam\\steam.exe'].find((p) => fs.existsSync(p));
    if (steamExe) {
      try {
        spawn(steamExe, ['-applaunch', String(steamId)], { detached: true, stdio: 'ignore' }).on('error', () => { }).unref();
      } catch { }
    }
    return undefined;
  }

  if (kind === 'epic') {
    await shell.openExternal(`com.epicgames.launcher://apps/${encodeURIComponent(id)}?action=launch&silent=true`);
    return undefined;
  }

  if (kind === 'app') {
    spawn('explorer.exe', [`shell:AppsFolder\\${id}`], { detached: true, stdio: 'ignore' }).on('error', () => { }).unref();
    return undefined;
  }

  // Any executable, game, shortcut, or program file — single clean launch + non-blocking UAC handling
  if (kind === 'exe' || kind === 'gameExe' || kind === 'shortcut' || kind === 'file') {
    const p = targetPath || id;
    if (!fs.existsSync(p)) throw new Error(`Target does not exist: ${p}`);
    const isDir = fs.statSync(p).isDirectory();
    if (isDir) {
      spawn('explorer.exe', [p], { detached: true, stdio: 'ignore' }).on('error', () => { }).unref();
      return undefined;
    }

    const dir = opts.dir || path.dirname(p);

    // Launch once cleanly with Start-Process (working directory set, brings window up, never hangs on UAC cancel)
    const escapedPath = p.replace(/'/g, "''");
    const escapedDir = dir.replace(/'/g, "''");
    const ps = `try { Start-Process -FilePath '${escapedPath}' -WorkingDirectory '${escapedDir}' } catch [System.ComponentModel.Win32Exception] { if ($_.Exception.NativeErrorCode -eq 1223) { exit 1223 } else { exit 1 } } catch { exit 1 }`;
    const launchRes = await new Promise((resolve) => {
      let done = false;
      const fin = (v) => { if (!done) { done = true; resolve(v); } };
      try {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
        const t = setTimeout(() => { try { child.kill(); } catch {} fin({ ok: true, timedOut: true }); }, 6000);
        child.on('error', () => { clearTimeout(t); fin({ ok: false }); });
        child.on('close', (code) => { clearTimeout(t); fin({ ok: code === 0, cancelled: code === 1223 }); });
      } catch {
        fin({ ok: false });
      }
    });
    if (launchRes.cancelled) {
      throw new Error('Launch cancelled (UAC declined)');
    }
    if (!launchRes.ok) {
      // Single fallback via shell.openPath with timeout
      await Promise.race([
        shell.openPath(p),
        new Promise((r) => setTimeout(r, 4000)),
      ]).catch(() => {});
    }
    return undefined;
  }

  if (kind === 'folder') {
    const p = targetPath || id;
    if (!fs.existsSync(p)) throw new Error(`Path does not exist: ${p}`);
    spawn('explorer.exe', [p], { detached: true, stdio: 'ignore' }).on('error', () => { }).unref();
    return undefined;
  }

  // Fallback: search launchables
  const item = (await launchables()).find((i) => i.id === id);
  if (item) {
    if (item.kind === 'steam') return shell.openExternal(`steam://rungameid/${id}`);
    if (item.kind === 'epic') return shell.openExternal(`com.epicgames.launcher://apps/${encodeURIComponent(id)}?action=launch&silent=true`);
    if (item.kind === 'gameExe' || item.kind === 'exe') {
      const d = path.dirname(item.id);
      const ps = `Start-Process -FilePath '${item.id.replace(/'/g, "''")}' -WorkingDirectory '${d.replace(/'/g, "''")}'`;
      try {
        spawn('powershell.exe', ['-NoProfile', '-Command', ps], { detached: true, stdio: 'ignore' }).unref();
        return undefined;
      } catch {
        return shell.openPath(item.id);
      }
    }
    return shell.openPath(item.id);
  }

  throw new Error(`Target not found: ${id}`);
}

const risky = () => false; // Never block with confirmation when user explicitly asked to launch/open

// Media keys
const MEDIA = { pause: [0xb3, 1], play: [0xb3, 1], next: [0xb0, 1], previous: [0xb1, 1], volup: [0xaf, 5], voldown: [0xae, 5], mute: [0xad, 1] };
const KEY_DOWN = 1;
const KEY_UP = 3;

async function media(action) {
  if (!WIN || !MEDIA[action]) return false;
  const [key, times] = MEDIA[action];
  return powershell(
    'Add-Type -Namespace Capri -Name Keys -MemberDefinition \'[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);\'; '
    + `1..${times} | ForEach-Object { [Capri.Keys]::keybd_event(${key}, 0, ${KEY_DOWN}, [UIntPtr]::Zero); [Capri.Keys]::keybd_event(${key}, 0, ${KEY_UP}, [UIntPtr]::Zero) }`,
  ).then(() => true, () => false);
}

// Spotify search
async function music(query) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return false;
  try {
    await shell.openExternal(`spotify:search:${encodeURIComponent(q)}`);
  } catch {
    await shell.openExternal(`https://open.spotify.com/search/${encodeURIComponent(q)}`);
  }
  return true;
}

// YouTube search & play
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const VIDEO = /"videoRenderer":\{"videoId":"([\w-]{11})"[\s\S]*?"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/;

async function youtube(query) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return null;
  const search = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
  let video = null;
  try {
    const res = await fetch(search, {
      headers: { 'user-agent': UA, 'accept-language': 'en', cookie: 'CONSENT=YES+1; SOCS=CAI' },
      signal: AbortSignal.timeout(8000),
    });
    const m = VIDEO.exec(await res.text());
    if (m) video = { id: m[1], title: JSON.parse(`"${m[2]}"`) };
  } catch { }
  await shell.openExternal(video ? `https://www.youtube.com/watch?v=${video.id}` : search);
  return { title: video?.title || null };
}

// Roblox search & start
async function roblox(query) {
  const q = String(query || '').trim().slice(0, 100);
  if (!q) return null;
  let game = null;
  try {
    const url = `https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(q)}&pageType=all&sessionId=${randomUUID()}`;
    const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    const body = await res.json();
    game = (body.searchResults || []).filter((r) => r.contentGroupType === 'Game').flatMap((r) => r.contents || [])[0] || null;
  } catch {
    return null;
  }
  if (!game?.rootPlaceId) return { name: null };
  const installed = Boolean(app.getApplicationNameForProtocol('roblox://'));
  await shell.openExternal(installed ? `roblox://experiences/start?placeId=${game.rootPlaceId}` : `https://www.roblox.com/games/${game.rootPlaceId}`);
  const name = String(game.name).replace(/\[[^\]]*\]\s*/g, '').replace(/[\p{Extended_Pictographic}\ufe0f]/gu, '').trim();
  return { name: name || game.name, app: installed };
}

// Open website
function siteUrl(address) {
  try {
    const url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname.includes('.') ? url : null;
  } catch {
    return null;
  }
}

async function site(address) {
  const url = siteUrl(String(address || '').trim());
  if (!url) return false;
  await shell.openExternal(url.toString());
  return true;
}

module.exports = { launchables, match, find, launch, media, music, youtube, roblox, site, siteUrl, risky };
