'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { app, shell } = require('electron');

const DEFAULT_FOLDERS = [
  {
    id: 'animations',
    name: 'Анимации Capri',
    nameEn: 'Capri Animations',
    icon: '🎬',
    type: 'animations',
    description: 'Все спрайты, лица, эмоции и кадры интро Capri.',
    descriptionEn: 'All sprites, faces, emotions and intro frames of Capri.',
    aliases: ['анимаций', 'анимации', 'анимация', 'спрайты', 'anim', 'animations']
  },
  {
    id: 'sounds',
    name: 'Звуки Capri',
    nameEn: 'Capri Sounds',
    icon: '🎵',
    type: 'sounds',
    description: 'Пользовательские звуки Capri.',
    descriptionEn: 'Custom Capri sound effects.',
    aliases: ['звуков', 'звуки', 'звук', 'войс', 'голос', 'sounds']
  },
  {
    id: 'config',
    name: 'Настройки и Игры',
    nameEn: 'Config & Games',
    icon: '⚙️',
    type: 'userData',
    description: 'Конфигурация, игры, папки и логи Capri.',
    descriptionEn: 'Capri configuration, games, folders and logs.',
    aliases: ['конфиг', 'настройки', 'капри', 'игры', 'данные', 'config']
  },
  {
    id: 'downloads',
    name: 'Загрузки',
    nameEn: 'Downloads',
    icon: '📥',
    type: 'downloads',
    description: 'Папка загрузок Windows.',
    descriptionEn: 'Windows Downloads folder.',
    aliases: ['загрузки', 'загрузок', 'скачанное', 'downloads']
  },
  {
    id: 'desktop',
    name: 'Рабочий стол',
    nameEn: 'Desktop',
    icon: '🖥️',
    type: 'desktop',
    description: 'Рабочий стол Windows.',
    descriptionEn: 'Windows Desktop folder.',
    aliases: ['рабочий стол', 'десктоп', 'desktop']
  },
  {
    id: 'documents',
    name: 'Документы',
    nameEn: 'Documents',
    icon: '📄',
    type: 'documents',
    description: 'Папка документов пользователя.',
    descriptionEn: 'Windows Documents folder.',
    aliases: ['документы', 'документов', 'documents']
  },
  {
    id: 'assistant',
    name: 'Папка ассистента',
    nameEn: 'Assistant Folder',
    icon: '🤖',
    type: 'assistant',
    description: 'Конфигурация и хуки Claude Code / Codex.',
    descriptionEn: 'Configuration and hooks for Claude Code / Codex.',
    aliases: ['ассистент', 'ассистента', 'клод', 'claude', 'assistant']
  }
];

function getFoldersFile() {
  return path.join(app.getPath('userData'), 'folders.json');
}

function expandEnv(str) {
  if (!str) return '';
  return str.replace(/%([^%]+)%/g, (_, n) => process.env[n] || '');
}

function resolveFolderPath(folder) {
  if (folder.type === 'animations') {
    const dir = path.join(app.getPath('userData'), 'animations');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  if (folder.type === 'sounds') {
    const dir = path.join(app.getPath('userData'), 'sounds');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  if (folder.type === 'userData') {
    return app.getPath('userData');
  }
  if (folder.type === 'downloads') {
    return app.getPath('downloads');
  }
  if (folder.type === 'desktop') {
    return app.getPath('desktop');
  }
  if (folder.type === 'documents') {
    return app.getPath('documents');
  }
  if (folder.type === 'assistant') {
    const claudeDir = path.join(os.homedir(), '.claude');
    if (fs.existsSync(claudeDir)) return claudeDir;
    const codexDir = path.join(os.homedir(), '.codex');
    if (fs.existsSync(codexDir)) return codexDir;
    return claudeDir;
  }
  if (folder.path) {
    return path.resolve(expandEnv(folder.path));
  }
  return '';
}

function loadFolders() {
  const file = getFoldersFile();
  let list = null;
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed) && parsed.length > 0) {
        list = parsed;
      }
    }
  } catch (err) {
    console.error('[capri:folders] failed to read folders.json:', err.message);
  }

  if (!list) {
    list = DEFAULT_FOLDERS;
    saveFolders(list);
  }

  return list.map((f) => ({
    ...f,
    resolvedPath: resolveFolderPath(f),
  }));
}

function saveFolders(list) {
  const file = getFoldersFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[capri:folders] failed to save folders.json:', err.message);
    return false;
  }
}

function openConfig() {
  const file = getFoldersFile();
  if (!fs.existsSync(file)) {
    saveFolders(DEFAULT_FOLDERS);
  }
  shell.openPath(file);
}

async function openFolder(folder) {
  if (!folder) return { ok: false, error: 'no folder specified' };
  const targetPath = folder.resolvedPath || resolveFolderPath(folder);
  if (!targetPath) return { ok: false, error: 'unresolved path' };

  try {
    if (!fs.existsSync(targetPath)) {
      fs.mkdirSync(targetPath, { recursive: true });
    }
    await shell.openPath(targetPath);
    return { ok: true, path: targetPath, label: folder.name || path.basename(targetPath) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = {
  DEFAULT_FOLDERS,
  getFoldersFile,
  loadFolders,
  saveFolders,
  openConfig,
  openFolder,
  resolveFolderPath,
};

