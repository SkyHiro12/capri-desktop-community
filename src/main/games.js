'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, shell } = require('electron');

const DEFAULT_GAMES = [
  {
    id: 'deadlock',
    name: 'Deadlock (Дедлок)',
    icon: '🎯',
    steamId: '1422450',
    aliases: ['deadlock', 'дедлок', 'лок', 'дед', 'дэдлок', 'дэд', 'deadl', 'lock']
  },
  {
    id: 'rematch',
    name: 'REMATCH (Рематч)',
    icon: '🥊',
    steamId: '2138720',
    aliases: ['rematch', 'рематч', 'матч', 'ремач', 'match']
  },
  {
    id: 'valorant',
    name: 'VALORANT (Валорант)',
    icon: '🔫',
    path: 'C:\\Riot Games\\VALORANT\\live\\VALORANT.exe',
    aliases: ['валорант', 'вал', 'валор', 'valorant', 'val']
  },
  {
    id: 'lol',
    name: 'League of Legends (Лига Легенд)',
    icon: '⚔️',
    path: 'C:\\Riot Games\\League of Legends\\LeagueClient.exe',
    aliases: ['лол', 'лига', 'лига легенд', 'league', 'league of legends', 'lol']
  },
  {
    id: 'genshin',
    name: 'Genshin Impact (Геншин)',
    icon: '✨',
    path: 'C:\\Program Files\\Genshin Impact\\Genshin Impact game\\GenshinImpact.exe',
    aliases: ['геншин', 'генш', 'genshin', 'genshin impact', 'ги']
  },
  {
    id: 'hsr',
    name: 'Honkai: Star Rail (ХСР)',
    icon: '🚂',
    path: 'C:\\Program Files\\Star Rail\\StarRail.exe',
    aliases: ['хср', 'стар рейл', 'star rail', 'honkai star rail', 'hsr', 'старрейл']
  },
  {
    id: 'zzz',
    name: 'Zenless Zone Zero (ZZZ)',
    icon: '📺',
    path: 'C:\\Program Files\\ZenlessZoneZero\\ZenlessZoneZero.exe',
    aliases: ['zzz', 'зенлесс', 'зенлес', 'zenless', 'zenless zone zero', 'зед']
  },
  {
    id: 'rvthereyet',
    name: 'RV There Yet (РВ)',
    icon: '🚐',
    path: 'C:\\Games\\RV There Yet\\Ride.exe',
    aliases: ['рв', 'рв зере йет', 'rv there yet', 'rv', 'райд', 'ride']
  },
  {
    id: 'wuthering',
    name: 'Wuthering Waves (Вува)',
    icon: '🌊',
    steamId: '3513350',
    aliases: ['вува', 'вуву', 'wuthering', 'wuthering waves', 'wuwa']
  },
  {
    id: 'osu',
    name: 'osu!(lazer) (Осу)',
    icon: '🎵',
    path: 'C:\\Users\\Public\\osu!.exe',
    fallbackPath: 'C:\\osu!\\osu!.exe',
    aliases: ['осу', 'осулазер', 'осу лазер', 'osu', 'osu!', 'osu lazer', 'osu laser']
  }
];

function getGamesFile() {
  return path.join(app.getPath('userData'), 'games.json');
}

function loadGames() {
  const file = getGamesFile();
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.error('[capri:games] failed to read games.json:', err.message);
  }
  // Initialize with defaults if missing or empty
  saveGames(DEFAULT_GAMES);
  return DEFAULT_GAMES;
}

function saveGames(list) {
  const file = getGamesFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[capri:games] failed to save games.json:', err.message);
    return false;
  }
}

function resetGames() {
  saveGames(DEFAULT_GAMES);
  return DEFAULT_GAMES;
}

function openConfig() {
  const file = getGamesFile();
  if (!fs.existsSync(file)) {
    saveGames(DEFAULT_GAMES);
  }
  shell.openPath(file);
}

function launchGame(game) {
  if (!game) return false;
  try {
    if (game.steamId) {
      shell.openExternal(`steam://rungameid/${game.steamId}`);
      return true;
    }
    if (game.path && fs.existsSync(game.path)) {
      spawn(game.path, [], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
    if (game.fallbackPath && fs.existsSync(game.fallbackPath)) {
      shell.openPath(game.fallbackPath);
      return true;
    }
    if (game.url) {
      shell.openExternal(game.url);
      return true;
    }
    if (game.path) {
      spawn('explorer.exe', [game.path], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
  } catch (err) {
    console.error('[capri:games] launch error:', err.message);
  }
  return false;
}

module.exports = {
  DEFAULT_GAMES,
  getGamesFile,
  loadGames,
  saveGames,
  resetGames,
  openConfig,
  launchGame,
};
