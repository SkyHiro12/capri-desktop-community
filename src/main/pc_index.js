'use strict';

/**
 * Persistent lightweight PC Index + Russian<->English Phonetic Fuzzy Matcher for Capri.
 * Stores a compact JSON catalog (%APPDATA%/capri-desktop/pc_index.json, typically < 500 KB)
 * of all installed games, apps, shortcuts, and folders across all drives.
 * Used as a smart fallback whenever speech recognition mishears a game, app, or folder name.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const PRUNE_DIRS = new Set([
  'windows', 'programdata', 'appdata', 'node_modules', '.git', '.venv', 'venv',
  '$recycle.bin', 'system volume information', 'recovery', 'perflogs',
  'msocache', 'windows.old', 'program files (x86)', 'program files',
  '__pycache__', '.cache', '.vscode', '.idea', 'temp', 'tmp', 'nvidia',
  'intel', 'amd', 'drivers', 'boot', 'efi', 'config.msi', 'documents and settings',
]);

const SKIP_LNK = /uninstall|readme|help|manual|website|support|license|documentation|release notes|deinstall|удалить|удаление|справка/i;

const RU_TO_LAT = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e',
  'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'i', 'к': 'k', 'л': 'l', 'м': 'm',
  'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u',
  'ф': 'f', 'х': 'h', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'sh', 'ъ': '',
  'ы': 'i', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya',
};

function toLatin(str) {
  let out = '';
  const low = String(str || '').toLowerCase();
  for (const ch of low) {
    out += Object.prototype.hasOwnProperty.call(RU_TO_LAT, ch) ? RU_TO_LAT[ch] : ch;
  }
  return out;
}

function cleanNorm(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9а-яё\s]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Phonetic skeleton: collapses common Russian/English STT confusions (c/k/q, w/v, ck/k, ph/f, g/k, d/t, double letters)
function phonetic(str) {
  let s = toLatin(cleanNorm(str)).replace(/\s+/g, '');
  s = s
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/qu/g, 'kv')
    .replace(/[cq]/g, 'k')
    .replace(/w/g, 'v')
    .replace(/y|j/g, 'i')
    .replace(/oo|ou/g, 'u')
    .replace(/ee|ea/g, 'i')
    .replace(/th/g, 't')
    .replace(/sh|ch|zh/g, 's')
    .replace(/x/g, 'ks')
    .replace(/z/g, 's')
    .replace(/(.)\1+/g, '$1');
  return s;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (!la) return lb;
  if (!lb) return la;
  if (Math.abs(la - lb) > Math.max(la, lb) * 0.65 + 4) return Math.max(la, lb);
  const prev = new Uint16Array(lb + 1);
  const curr = new Uint16Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev.set(curr);
  }
  return prev[lb];
}

function trigrams(s) {
  const t = `  ${s} `;
  const set = new Set();
  for (let i = 0; i <= t.length - 3; i++) set.add(t.slice(i, i + 3));
  return set;
}

function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const ta = trigrams(a);
  const tb = trigrams(b);
  let common = 0;
  for (const g of ta) if (tb.has(g)) common++;
  return (2 * common) / (ta.size + tb.size);
}

function pairSimilarity(qRaw, qLat, qPhon, cRaw, cLat, cPhon) {
  if (!qLat || !cLat) return 0;
  if (qRaw === cRaw || qLat === cLat) return 100;
  const qCompact = qLat.replace(/\s+/g, '');
  const cCompact = cLat.replace(/\s+/g, '');
  if (qCompact === cCompact) return 98;
  if (qPhon && cPhon && qPhon === cPhon && qPhon.length >= 3) return 95;

  let best = 0;

  // Substring / prefix match
  if (qCompact.length >= 3 && cCompact.length >= 3) {
    if (cCompact.startsWith(qCompact)) {
      best = Math.max(best, Math.min(93, 72 + Math.round((qCompact.length / cCompact.length) * 22)));
    } else if (cCompact.includes(qCompact)) {
      best = Math.max(best, Math.min(89, 64 + Math.round((qCompact.length / cCompact.length) * 24)));
    } else if (qCompact.includes(cCompact) && cCompact.length >= 4) {
      best = Math.max(best, Math.min(86, 62 + Math.round((cCompact.length / qCompact.length) * 22)));
    }
  }

  // Word token overlap (e.g. "art craft" vs "Artcraft", "cyber punk" vs "Cyberpunk 2077")
  const qTokens = qLat.split(' ').filter((w) => w.length >= 2);
  const cTokens = cLat.split(' ').filter((w) => w.length >= 2);
  if (qTokens.length > 0 && cTokens.length > 0) {
    let matched = 0;
    for (const qt of qTokens) {
      const qtP = phonetic(qt);
      let tokBest = 0;
      for (const ct of cTokens) {
        if (ct === qt) { tokBest = 1; break; }
        if (ct.startsWith(qt) || qt.startsWith(ct)) tokBest = Math.max(tokBest, 0.85);
        const ctP = phonetic(ct);
        if (qtP.length >= 3 && ctP.length >= 3) {
          const dist = levenshtein(qtP, ctP);
          const sim = 1 - dist / Math.max(qtP.length, ctP.length);
          if (sim >= 0.72) tokBest = Math.max(tokBest, sim * 0.92);
        }
      }
      matched += tokBest;
    }
    const tokenScore = Math.round((matched / qTokens.length) * 84);
    if (matched >= 0.7) best = Math.max(best, tokenScore);
  }

  // Normalized Levenshtein on compact Latin & phonetic skeletons
  const maxL = Math.max(qCompact.length, cCompact.length);
  if (maxL >= 3) {
    const levLat = 1 - levenshtein(qCompact, cCompact) / maxL;
    if (levLat >= 0.58) best = Math.max(best, Math.round(levLat * 92));
  }
  const maxP = Math.max(qPhon.length, cPhon.length);
  if (maxP >= 3) {
    const levPhon = 1 - levenshtein(qPhon, cPhon) / maxP;
    if (levPhon >= 0.62) best = Math.max(best, Math.round(levPhon * 90));
  }

  // Trigram Dice similarity
  const diceLat = diceSimilarity(qCompact, cCompact);
  const dicePhon = diceSimilarity(qPhon, cPhon);
  const diceMax = Math.max(diceLat, dicePhon);
  if (diceMax >= 0.48) best = Math.max(best, Math.round(diceMax * 88));

  return best;
}

function getIndexPath() {
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(roaming, 'capri-desktop', 'pc_index.json');
}

function getDrives() {
  const drives = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`;
    try {
      if (fs.existsSync(root)) drives.push(root);
    } catch {}
  }
  return drives;
}

function parseSteamLibraries(drives) {
  const libs = new Set();
  const candidates = [];
  for (const d of drives) {
    candidates.push(path.join(d, 'Steam'), path.join(d, 'SteamLibrary'), path.join(d, 'Program Files (x86)', 'Steam'), path.join(d, 'Games', 'Steam'));
  }
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'steamapps'))) libs.add(path.normalize(c));
    const vdf = path.join(c, 'steamapps', 'libraryfolders.vdf');
    if (fs.existsSync(vdf)) {
      try {
        const text = fs.readFileSync(vdf, 'utf8');
        for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) {
          const p = path.normalize(m[1].replace(/\\\\/g, '\\'));
          if (fs.existsSync(path.join(p, 'steamapps'))) libs.add(p);
        }
      } catch {}
    }
  }
  return [...libs];
}

let cachedIndex = null;
let building = null;

function buildIndexSync() {
  const started = Date.now();
  const items = [];
  const seen = new Set();

  const addItem = (entry) => {
    const key = `${entry.kind}:${String(entry.id || entry.path || entry.name).toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    const aliases = (entry.aliases || []).filter(Boolean);
    const allNames = [entry.name, ...aliases].map((n) => ({
      raw: cleanNorm(n),
      lat: toLatin(cleanNorm(n)),
      phon: phonetic(n),
    })).filter((x) => x.lat.length >= 2);
    if (!allNames.length) return;
    items.push({ ...entry, _names: allNames });
  };

  const drives = getDrives();

  // 1. Custom games.json
  try {
    const gamesFile = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'capri-desktop', 'games.json');
    if (fs.existsSync(gamesFile)) {
      const list = JSON.parse(fs.readFileSync(gamesFile, 'utf8'));
      if (Array.isArray(list)) {
        for (const g of list) {
          addItem({
            name: g.name,
            kind: g.steamId ? 'steam' : 'exe',
            appid: g.steamId || undefined,
            id: g.steamId ? String(g.steamId) : (g.path || g.fallbackPath || g.id),
            path: g.path || g.fallbackPath || undefined,
            aliases: g.aliases || [],
            priority: 12,
          });
        }
      }
    }
  } catch {}

  // 2. Steam installed games across all drives
  const steamLibs = parseSteamLibraries(drives);
  for (const lib of steamLibs) {
    const appsDir = path.join(lib, 'steamapps');
    let files = [];
    try { files = fs.readdirSync(appsDir); } catch { continue; }
    for (const f of files) {
      if (!f.startsWith('appmanifest_') || !f.endsWith('.acf')) continue;
      try {
        const text = fs.readFileSync(path.join(appsDir, f), 'utf8');
        const appid = /"appid"\s+"(\d+)"/i.exec(text)?.[1];
        const name = /"name"\s+"([^"]+)"/i.exec(text)?.[1];
        const installdir = /"installdir"\s+"([^"]+)"/i.exec(text)?.[1];
        if (!appid || !name) continue;
        if (/redistributable|steamworks|proton|runtime|dedicated server/i.test(name)) continue;
        const gameDir = installdir ? path.join(appsDir, 'common', installdir) : '';
        addItem({
          name,
          kind: 'steam',
          appid,
          id: appid,
          gameDir: gameDir && fs.existsSync(gameDir) ? gameDir : undefined,
          aliases: installdir && installdir !== name ? [installdir] : [],
          priority: 10,
        });
      } catch {}
    }
  }

  // 3. Start Menu & Desktop shortcuts (.lnk / .url)
  const shortcutDirs = [
    path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(os.homedir(), 'Desktop'),
    'C:\\Users\\Public\\Desktop',
  ];
  const scanShortcuts = (dir, depth = 0) => {
    if (depth > 3 || !dir || !fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        scanShortcuts(full, depth + 1);
      } else if (e.isFile() && /\.(lnk|url)$/i.test(e.name) && !SKIP_LNK.test(e.name)) {
        const base = e.name.replace(/\.(lnk|url)$/i, '').trim();
        addItem({
          name: base,
          kind: 'shortcut',
          id: full,
          path: full,
          priority: 8,
        });
      }
    }
  };
  for (const d of shortcutDirs) scanShortcuts(d, 0);

  // 4. Windows Registry App Paths
  for (const hive of ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths']) {
    try {
      const out = execFileSync('reg.exe', ['query', hive], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      for (const line of out.split(/\r?\n/)) {
        const keyPath = line.trim();
        if (!keyPath.toLowerCase().endsWith('.exe')) continue;
        const exeName = path.basename(keyPath);
        const appName = exeName.replace(/\.exe$/i, '');
        if (/setup|unins|update|helper|crash|daemon/i.test(appName)) continue;
        try {
          const valOut = execFileSync('reg.exe', ['query', keyPath, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: 1500 });
          const m = /REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(valOut);
          if (m) {
            const exePath = m[1].trim().replace(/^"|"$/g, '');
            if (exePath && fs.existsSync(exePath)) {
              addItem({
                name: appName,
                kind: 'exe',
                id: exePath,
                path: exePath,
                priority: 7,
              });
            }
          }
        } catch {}
      }
    } catch {}
  }

  // 5. Folders across all drives (depth 0..2) + User Desktop/Documents/Downloads/Games
  const folderRoots = [
    ...drives.map((d) => ({ dir: d, maxDepth: 2 })),
    { dir: path.join(os.homedir(), 'Desktop'), maxDepth: 2 },
    { dir: path.join(os.homedir(), 'Documents'), maxDepth: 2 },
    { dir: path.join(os.homedir(), 'Downloads'), maxDepth: 2 },
    { dir: path.join(os.homedir(), 'Pictures'), maxDepth: 1 },
    { dir: path.join(os.homedir(), 'Videos'), maxDepth: 1 },
    { dir: path.join(os.homedir(), 'Music'), maxDepth: 1 },
  ];

  const scanFolders = (dir, depth, maxDepth) => {
    if (depth > maxDepth || !dir || !fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const lower = e.name.toLowerCase();
      if (lower.startsWith('.') || lower.startsWith('$') || PRUNE_DIRS.has(lower)) continue;
      const full = path.join(dir, e.name);
      addItem({
        name: e.name,
        kind: 'folder',
        id: full,
        path: full,
        parent: path.basename(dir) || dir,
        priority: depth === 0 ? 5 : 3,
      });
      if (depth < maxDepth) {
        // Also scan shallow exe inside Games / Programs style root dirs
        if (/games|riot games|hoyoverse|hoyoplay|osu|program/i.test(e.name)) {
          scanFolders(full, depth + 1, maxDepth);
        } else if (depth < 1) {
          scanFolders(full, depth + 1, maxDepth);
        }
      }
    }
  };
  for (const r of folderRoots) scanFolders(r.dir, 0, r.maxDepth);

  // 6. Custom configured folders.json
  try {
    const foldersFile = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'capri-desktop', 'folders.json');
    if (fs.existsSync(foldersFile)) {
      const list = JSON.parse(fs.readFileSync(foldersFile, 'utf8'));
      if (Array.isArray(list)) {
        for (const f of list) {
          if (f.path && fs.existsSync(f.path)) {
            addItem({
              name: f.name || path.basename(f.path),
              kind: 'folder',
              id: f.path,
              path: f.path,
              aliases: f.aliases || [],
              priority: 9,
            });
          }
        }
      }
    }
  } catch {}

  const indexData = {
    updatedAt: Date.now(),
    elapsedMs: Date.now() - started,
    count: items.length,
    items,
  };

  try {
    const p = getIndexPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    // Store compact version without precomputed _names to keep file tiny (< 300 KB)
    const compact = {
      updatedAt: indexData.updatedAt,
      elapsedMs: indexData.elapsedMs,
      count: indexData.count,
      items: items.map(({ _names, ...rest }) => rest),
    };
    fs.writeFileSync(p, JSON.stringify(compact), 'utf8');
  } catch {}

  cachedIndex = indexData;
  return indexData;
}

function hydrate(compact) {
  if (!compact || !Array.isArray(compact.items)) return null;
  const items = compact.items.map((entry) => {
    const aliases = (entry.aliases || []).filter(Boolean);
    const allNames = [entry.name, ...aliases].map((n) => ({
      raw: cleanNorm(n),
      lat: toLatin(cleanNorm(n)),
      phon: phonetic(n),
    })).filter((x) => x.lat.length >= 2);
    return { ...entry, _names: allNames };
  });
  return { ...compact, items };
}

function loadIndex({ allowRebuild = true } = {}) {
  if (cachedIndex && Date.now() - cachedIndex.updatedAt < 6 * 3600 * 1000) {
    return cachedIndex;
  }
  const p = getIndexPath();
  if (fs.existsSync(p)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      const hydrated = hydrate(parsed);
      if (hydrated && hydrated.items.length > 0) {
        cachedIndex = hydrated;
        if (allowRebuild && Date.now() - hydrated.updatedAt > 6 * 3600 * 1000) {
          rebuildAsync();
        }
        return cachedIndex;
      }
    } catch {}
  }
  return allowRebuild ? buildIndexSync() : { updatedAt: 0, count: 0, items: [] };
}

function rebuildAsync() {
  if (building) return building;
  building = new Promise((resolve) => {
    setTimeout(() => {
      try {
        resolve(buildIndexSync());
      } catch {
        resolve(cachedIndex || { updatedAt: 0, count: 0, items: [] });
      } finally {
        building = null;
      }
    }, 50);
  });
  return building;
}

/**
 * Fuzzy search across the full PC index.
 * @param {string} query - raw or cleaned spoken query
 * @param {object} [opts]
 * @param {'any'|'folder'|'app'|'game'} [opts.prefer='any']
 * @param {number} [opts.minScore=62]
 * @param {number} [opts.limit=5]
 */
function fuzzySearch(query, { prefer = 'any', minScore = 62, limit = 5 } = {}) {
  const qRaw = cleanNorm(query);
  if (!qRaw || qRaw.length < 2) return [];
  const qLat = toLatin(qRaw);
  const qPhon = phonetic(qRaw);
  const idx = loadIndex();
  if (!idx || !idx.items.length) return [];

  const results = [];
  for (const item of idx.items) {
    if (prefer === 'folder' && item.kind !== 'folder') continue;
    if (prefer === 'game' && !['steam', 'exe', 'shortcut'].includes(item.kind)) continue;
    if (prefer === 'app' && item.kind === 'folder') continue;

    let best = 0;
    for (const n of item._names) {
      const s = pairSimilarity(qRaw, qLat, qPhon, n.raw, n.lat, n.phon);
      if (s > best) best = s;
    }

    if (best >= minScore) {
      let bonus = 0;
      if (prefer === 'folder' && item.kind === 'folder') bonus += 6;
      if (prefer === 'any' && item.kind !== 'folder') bonus += 4;
      bonus += Math.min(4, Math.floor((item.priority || 0) / 3));
      results.push({
        name: item.name,
        kind: item.kind,
        id: item.id,
        path: item.path,
        appid: item.appid,
        gameDir: item.gameDir,
        score: Math.min(100, best + bonus),
        rawScore: best,
      });
    }
  }

  results.sort((a, b) => b.score - a.score || b.rawScore - a.rawScore);
  return results.slice(0, limit);
}

function findBest(query, opts = {}) {
  const hits = fuzzySearch(query, { ...opts, limit: 1 });
  return hits.length ? hits[0] : null;
}

module.exports = {
  buildIndexSync,
  loadIndex,
  rebuildAsync,
  fuzzySearch,
  findBest,
  getIndexPath,
  toLatin,
  phonetic,
};
