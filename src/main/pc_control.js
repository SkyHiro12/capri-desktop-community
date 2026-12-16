'use strict';

const { execFile } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

function getPythonPath() {
  const localApp = process.env.LOCALAPPDATA || '';
  for (const ver of ['Python314', 'Python313', 'Python312', 'Python311', 'Python310']) {
    const p1 = path.join(localApp, 'Programs', 'Python', ver, 'python.exe');
    if (localApp && fs.existsSync(p1)) return p1;
    const p2 = path.join('C:\\', ver, 'python.exe');
    if (fs.existsSync(p2)) return p2;
  }
  return 'python.exe';
}

function getVolumeScriptPath() {
  const candidates = [
    path.join(__dirname, 'volume.py').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`),
    path.join(__dirname, 'volume.py'),
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'src', 'main', 'volume.py'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function runVolumePy(args) {
  return new Promise((resolve) => {
    const pythonExe = getPythonPath();
    const script = getVolumeScriptPath();
    execFile(pythonExe, [script, ...args], { windowsHide: true, timeout: 5000 }, (err, stdout, stderr) => {
      if (err) {
        console.error('[pc_control:volume.py error]', err, stderr);
        resolve(null);
        return;
      }
      resolve(stdout.trim());
    });
  });
}

function runPowerShell(script) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`,
    ], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout.trim());
    });
  });
}

function lockWorkstation() {
  return new Promise((resolve, reject) => {
    execFile('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true }, (err) => {
      if (err) return reject(err);
      resolve(true);
    });
  });
}

function sleepWorkstation() {
  return runPowerShell('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)');
}

function scheduleShutdown(seconds = 3600) {
  return new Promise((resolve, reject) => {
    const s = Math.max(0, parseInt(seconds, 10) || 0);
    execFile('shutdown.exe', ['/s', '/t', String(s)], { windowsHide: true }, (err) => {
      if (err) return reject(err);
      resolve(true);
    });
  });
}

function cancelShutdown() {
  return new Promise((resolve, reject) => {
    execFile('shutdown.exe', ['/a'], { windowsHide: true }, (err) => {
      if (err) return reject(err);
      resolve(true);
    });
  });
}

async function volumeUp(delta = 10) {
  const res = await runVolumePy(['up', String(delta)]);
  if (res) return res;
  return runPowerShell('$w = New-Object -ComObject WScript.Shell; 1..5 | ForEach-Object { $w.SendKeys([char]175) }');
}

async function volumeDown(delta = 10) {
  const res = await runVolumePy(['down', String(delta)]);
  if (res) return res;
  return runPowerShell('$w = New-Object -ComObject WScript.Shell; 1..5 | ForEach-Object { $w.SendKeys([char]174) }');
}

async function volumeMute() {
  const res = await runVolumePy(['mute']);
  if (res) return res;
  return runPowerShell('$w = New-Object -ComObject WScript.Shell; $w.SendKeys([char]173)');
}

async function volumeSet(percent = 50) {
  const p = Math.max(0, Math.min(100, Math.round(Number(percent) || 50)));
  const res = await runVolumePy(['set', String(p)]);
  if (res) return res;
  console.warn('[pc_control] volumeSet: pycaw volume.py failed, skipping dangerous volume down fallback.');
  return null;
}

function getSystemStatus(activeWindow = null, vpnStatus = null) {
  const totalMemGb = (os.totalmem() / (1024 ** 3)).toFixed(1);
  const freeMemGb = (os.freemem() / (1024 ** 3)).toFixed(1);
  const usedMemGb = ((os.totalmem() - os.freemem()) / (1024 ** 3)).toFixed(1);
  const memPercent = Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);

  const uptimeSec = os.uptime();
  const hours = Math.floor(uptimeSec / 3600);
  const minutes = Math.floor((uptimeSec % 3600) / 60);

  return {
    cpuCount: os.cpus().length,
    cpuModel: os.cpus()[0]?.model || 'CPU',
    memory: {
      used: usedMemGb,
      total: totalMemGb,
      free: freeMemGb,
      percent: memPercent,
    },
    uptime: `${hours}h ${minutes}m`,
    activeWindow: activeWindow || 'Desktop',
    vpn: vpnStatus || 'None',
    hostname: os.hostname(),
    platform: process.platform,
  };
}

function mediaControl(action) {
  const map = {
    play: 0xB3,
    pause: 0xB3,
    playpause: 0xB3,
    next: 0xB0,
    previous: 0xB1,
    volup: 0xAF,
    voldown: 0xAE,
    mute: 0xAD,
  };
  const vk = map[String(action).toLowerCase()];
  if (!vk) return Promise.resolve(false);
  return new Promise((resolve) => {
    const pythonExe = getPythonPath();
    execFile(pythonExe, ['-c', `import ctypes; ctypes.windll.user32.keybd_event(${vk}, 0, 0, 0); ctypes.windll.user32.keybd_event(${vk}, 0, 2, 0)`], { windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

module.exports = {
  lockWorkstation,
  sleepWorkstation,
  scheduleShutdown,
  cancelShutdown,
  volumeUp,
  volumeDown,
  volumeMute,
  volumeSet,
  getSystemStatus,
  mediaControl,
};
