'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execSync } = require('node:child_process');
const { desktopCapturer, screen } = require('electron');
const pcControl = require('./pc_control');
const tts = require('./tts');

const WAKE_TEXT_RE = /^(?:hey\s+|hi\s+|эй\s+|хей\s+)?(?:капри|capri)(?:[\s,.:!?]+|$)/i;

class CapriDiscordBot {
  constructor({ getConfig, setConfig, onSay, onChat, getActiveWindow, getVpnStatus, onVcSpeaking, log }) {
    this.getConfig = getConfig;
    this.setConfig = setConfig;
    this.onSay = onSay;
    this.onChat = onChat;
    this.getActiveWindow = getActiveWindow;
    this.getVpnStatus = getVpnStatus;
    this.onVcSpeaking = onVcSpeaking;
    this.log = log || console.log;

    this.proc = null;
    this.stopping = false;
    this.ready = false;
    this.botUser = '';
    this.inVoice = false;
    this.voiceChannel = null;
    this.lastError = '';
    this.restartTimer = null;
    this.restartCount = 0;
    this.pendingDms = new Map();
  }

  get contacts() {
    const c = this.getConfig()?.discordContacts;
    return (c && typeof c === 'object') ? c : {};
  }

  get token() {
    return this.getConfig()?.discordBotToken?.trim() || '';
  }

  get ownerId() {
    const id = this.getConfig()?.discordOwnerId;
    return id ? String(id).trim() : '';
  }

  getStatus() {
    return {
      configured: Boolean(this.token),
      running: Boolean(this.proc),
      ready: this.ready,
      botUser: this.botUser,
      ownerId: this.ownerId,
      inVoice: this.inVoice,
      voiceChannel: this.voiceChannel,
      lastError: this.lastError,
    };
  }

  getPythonExe() {
    const localApp = process.env.LOCALAPPDATA || '';
    for (const ver of ['Python314', 'Python313', 'Python312', 'Python311', 'Python310']) {
      const p1 = path.join(localApp, 'Programs', 'Python', ver, 'python.exe');
      if (localApp && fs.existsSync(p1)) return p1;
      const p2 = path.join('C:\\', ver, 'python.exe');
      if (fs.existsSync(p2)) return p2;
    }
    return 'python.exe';
  }

  getScriptPath() {
    const unpacked = path.join(__dirname, 'discord_bot.py').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    if (fs.existsSync(unpacked)) return unpacked;
    return path.join(__dirname, 'discord_bot.py');
  }

  sendCmd(obj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return false;
    try {
      this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  start() {
    if (this.proc) return;
    const token = this.token;
    if (!token) {
      this.log?.('[discord] not started: discordBotToken not set in config');
      return;
    }
    const scriptPath = this.getScriptPath();
    if (!fs.existsSync(scriptPath)) {
      this.log?.('[discord] discord_bot.py not found at:', scriptPath);
      return;
    }
    this.stopping = false;
    this.ready = false;
    this.lastError = '';
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    const pythonExe = this.getPythonExe();
    this.log?.('[discord] starting bot with token:', token.slice(0, 10) + '...');
    try {
      this.proc = spawn(pythonExe, ['-u', scriptPath], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          CAPRI_DISCORD_TOKEN: token,
          CAPRI_DISCORD_CONTACTS: JSON.stringify(this.contacts),
        },
      });
      this.proc.on('error', (err) => {
        this.lastError = err.message;
        this.log?.('[discord:error]', err.message);
      });

      let buf = '';
      this.proc.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            this.handleBridgeEvent(msg).catch((err) => {
              this.log?.('[discord] event handler error:', err.message);
            });
          } catch { }
        }
      });

      this.proc.stderr.on('data', (chunk) => {
        const s = chunk.toString().trim();
        if (s && !s.includes('PyNaCl is not installed')) {
          this.log?.('[discord:stderr]', s.slice(0, 400));
        }
      });

      this.proc.on('exit', (code) => {
        this.log?.('[discord] exited with code:', code);
        this.proc = null;
        this.ready = false;
        this.inVoice = false;
        this.voiceChannel = null;
        if (this.onVcSpeaking) this.onVcSpeaking(false);
        for (const [reqId, p] of this.pendingDms.entries()) {
          clearTimeout(p.timer);
          p.resolve({ ok: false, error: 'bot_stopped' });
          this.pendingDms.delete(reqId);
        }
        if (!this.stopping && this.token && !this.lastError.includes('Invalid Discord') && !this.lastError.includes('Message Content') && this.restartCount < 5) {
          this.restartCount += 1;
          const delay = Math.min(30000, 4000 * this.restartCount);
          this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            this.start();
          }, delay);
        }
      });
    } catch (err) {
      this.lastError = err.message;
      this.log?.('[discord] failed to spawn:', err.message);
    }
  }

  stop() {
    this.stopping = true;
    this.ready = false;
    this.inVoice = false;
    this.voiceChannel = null;
    if (this.onVcSpeaking) this.onVcSpeaking(false);
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.proc) {
      this.sendCmd({ cmd: 'stop' });
      const pid = this.proc.pid;
      this.proc = null;
      setTimeout(() => {
        try { execSync(`taskkill /F /PID ${pid} /T`, { stdio: 'ignore' }); } catch { }
      }, 400);
    }
  }

  restart() {
    this.stop();
    this.restartCount = 0;
    setTimeout(() => this.start(), 600);
  }

  async speakInVoice(text) {
    if (!this.proc || !this.inVoice || !text) return false;
    try {
      const synth = await tts.synthesize(text);
      if (synth?.ok && synth.audio) {
        const tmpFile = path.join(os.tmpdir(), `capri_dc_vc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`);
        fs.writeFileSync(tmpFile, Buffer.from(synth.audio, 'base64'));
        return this.sendCmd({ cmd: 'play_vc', file: tmpFile, cleanup: true });
      }
    } catch { }
    return false;
  }

  sendTo({ target = '', message = '', isChannel = false } = {}) {
    return new Promise((resolve) => {
      if (!this.token) return resolve({ ok: false, error: 'not_configured' });
      if (!this.proc || !this.ready) return resolve({ ok: false, error: 'not_connected', lastError: this.lastError });
      const reqId = `dm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => {
        this.pendingDms.delete(reqId);
        resolve({ ok: false, error: 'timeout' });
      }, 10000);
      this.pendingDms.set(reqId, { resolve, timer });
      if (!this.sendCmd({ cmd: 'dm_user', reqId, target, message, isChannel: Boolean(isChannel) })) {
        clearTimeout(timer);
        this.pendingDms.delete(reqId);
        resolve({ ok: false, error: 'send_failed' });
      }
    });
  }

  async handleBridgeEvent(msg) {
    switch (msg.event) {
      case 'ready':
        this.ready = true;
        this.restartCount = 0;
        this.botUser = msg.user || '';
        this.lastError = '';
        this.log?.(`[discord] online as ${this.botUser} (${msg.guilds || 0} servers)`);
        break;
      case 'vc_state':
        this.inVoice = Boolean(msg.inVoice);
        this.voiceChannel = msg.channel || null;
        this.log?.('[discord] vc_state:', this.inVoice ? `joined ${this.voiceChannel}` : 'left');
        break;
      case 'vc_speaking':
        this.onVcSpeaking?.(Boolean(msg.on));
        break;
      case 'auth_error':
      case 'intents_error':
        this.lastError = msg.message || msg.event;
        this.log?.('[discord]', this.lastError);
        break;
      case 'offline':
        this.lastError = msg.message || 'offline';
        this.log?.('[discord]', this.lastError);
        break;
      case 'info':
        this.log?.('[discord]', msg.message || '');
        break;
      case 'dm_result': {
        const p = this.pendingDms.get(msg.reqId);
        if (p) {
          clearTimeout(p.timer);
          this.pendingDms.delete(msg.reqId);
          p.resolve(msg);
        }
        break;
      }
      case 'contact_resolved': {
        const alias = String(msg.alias || '').toLowerCase();
        const uid = String(msg.userId || '');
        if (alias && uid) {
          const next = { ...this.contacts, [alias]: uid };
          await this.setConfig({ discordContacts: next });
          this.sendCmd({ cmd: 'set_contacts', contacts: next });
          if (msg.channelId) {
            await this.sendText(msg.channelId, `📇 Saved contact **${alias}** → **${msg.name || uid}** (<@${uid}>)! Now you can say *"Капри, напиши ${alias} ..."*.`);
          }
        }
        break;
      }
      case 'error':
      case 'vc_error':
      case 'cmd_error':
        this.log?.('[discord]', msg.event, msg.message || '');
        break;
      case 'message':
        await this.handleMessage(msg);
        break;
      default:
        break;
    }
  }

  async handleMessage(msg) {
    const channelId = msg.channelId;
    const authorId = msg.authorId;
    const isDm = Boolean(msg.isDm);
    const mentioned = Boolean(msg.mentioned);
    const raw = (msg.content || '').trim();
    const cleanText = (msg.cleanContent || '').trim();
    if (!raw) return;

    const isCommand = raw.startsWith('!') || raw.startsWith('/');
    const wakeMatch = WAKE_TEXT_RE.test(cleanText);

    // In server channels, only react to commands (!cmd), @mentions, or messages starting with "Капри ..." / "Capri ..."
    if (!isDm && !isCommand && !mentioned && !wakeMatch) return;

    let owner = this.ownerId;

    // Auto-pair the first user who messages in DM or uses !start / !pair / !help
    if (!owner && (isDm || /^(!|\/)(start|pair|help)\b/i.test(raw))) {
      await this.setConfig({ discordOwnerId: authorId });
      owner = authorId;
      this.log?.('[discord] paired owner:', authorId, msg.authorName);
      await this.sendText(
        channelId,
        `🎉 **Link Established!**\nHey ${msg.authorName}! I'm **Capri** — bonded to your rig now. Type \`!help\` to see all commands.`
      );
      if (/^(!|\/)(start|pair)\b/i.test(raw)) return;
    }

    const isOwner = Boolean(owner && authorId === owner);

    // In DMs, block non-owners
    if (isDm && !isOwner) {
      await this.sendText(channelId, '⛔ *Access denied. Capri is currently bonded to another netrunner.*');
      return;
    }

    // Parse !command or /command
    if (isCommand) {
      const normalized = raw.replace(/^\//, '!');
      const lower = normalized.toLowerCase();

      if (lower === '!help' || lower === '!start') {
        const help = [
          '⚡ **Capri Desktop Companion (Discord):**',
          '',
          '🎙️ `!join` — join your current Voice Channel (Capri speaks directly in VC!)',
          '👋 `!leave` — leave Voice Channel',
          '📸 `!screen` — live screenshot of your PC *(owner)*',
          '📊 `!status` — CPU, RAM, active window *(owner)*',
          '🔒 `!lock` — lock workstation *(owner)*',
          '🔇 `!mute` / 🔊 `!volup` / 🔉 `!voldown` / 🎚️ `!vol <0-100>` *(owner)*',
          '💤 `!sleep <min>` / 🚫 `!cancel` — schedule/abort PC shutdown *(owner)*',
          '🗣️ `!say <phrase>` — speak through PC speakers & VC *(owner)*',
          '📇 `!contact <name> @user` / `!contacts` — save voice nickname alias *(owner)*',
          '',
          '💬 *Mention me (`@Capri`) or start with `Капри ...` to chat — I reply in text and with my real voice!*',
        ].join('\n');
        await this.sendText(channelId, help);
        return;
      }

      if (lower === '!join' || lower === '!войс' || lower === '!vc') {
        if (!isOwner && !msg.guildId) {
          await this.sendText(channelId, '⛔ Owner only.');
          return;
        }
        this.sendCmd({ cmd: 'join_vc', voiceChannelId: msg.authorVoiceChannelId, channelId });
        return;
      }

      if (lower === '!leave' || lower === '!выйди' || lower === '!dc') {
        if (!isOwner && !msg.guildId) {
          await this.sendText(channelId, '⛔ Owner only.');
          return;
        }
        this.sendCmd({ cmd: 'leave_vc', channelId });
        return;
      }

      // Owner-only PC control commands
      const ownerCmds = ['!screen', '!status', '!lock', '!mute', '!volup', '!voldown', '!cancel', '!contacts'];
      const isOwnerCmd = ownerCmds.includes(lower) || /^!(vol(?:ume)?|sleep|say|contact)\s+/i.test(normalized);
      if (isOwnerCmd && !isOwner) {
        await this.sendText(channelId, '⛔ Only my netrunner (owner) can control their PC.');
        return;
      }

      if (lower === '!screen') {
        this.sendCmd({ cmd: 'typing', channelId });
        const photoBuf = await this.captureScreen();
        if (photoBuf) {
          const tmpFile = path.join(os.tmpdir(), `capri_dc_screen_${Date.now()}.jpg`);
          fs.writeFileSync(tmpFile, photoBuf);
          this.sendCmd({ cmd: 'send_file', channelId, file: tmpFile, filename: 'screen.jpg', caption: '📸 Desktop live feed from Night City!', cleanup: true });
        } else {
          await this.sendText(channelId, '❌ Failed to capture screen.');
        }
        return;
      }

      if (lower === '!status') {
        const win = this.getActiveWindow ? this.getActiveWindow() : null;
        const st = pcControl.getSystemStatus(win, null);
        const statusMsg = [
          '📊 **PC System Status:**',
          `🖥️ **Active Window:** ${st.activeWindow}`,
          `🧠 **CPU:** ${st.cpuModel} (${st.cpuCount} cores)`,
          `💾 **RAM:** ${st.memory.used} / ${st.memory.total} GB (${st.memory.percent}%)`,
          `⏱️ **Uptime:** ${st.uptime}`,
        ].join('\n');
        await this.sendText(channelId, statusMsg);
        return;
      }

      if (lower === '!lock') {
        await pcControl.lockWorkstation();
        await this.sendText(channelId, '🔒 Workstation locked. No corpo rats are touching your rig!');
        return;
      }

      if (lower === '!mute') {
        await pcControl.volumeMute();
        await this.sendText(channelId, '🔇 Sound toggled (Mute/Unmute).');
        return;
      }

      if (lower === '!volup') {
        await pcControl.volumeUp(5);
        await this.sendText(channelId, '🔊 Turned volume up (+10%).');
        return;
      }

      if (lower === '!voldown') {
        await pcControl.volumeDown(5);
        await this.sendText(channelId, '🔉 Turned volume down (-10%).');
        return;
      }

      const volMatch = normalized.match(/^!vol(?:ume)?\s+(\d+)$/i);
      if (volMatch) {
        const lvl = Math.max(0, Math.min(100, parseInt(volMatch[1], 10)));
        await pcControl.volumeSet(lvl);
        await this.sendText(channelId, `🎚️ Master volume set to ${lvl}%.`);
        return;
      }

      const sleepMatch = normalized.match(/^!sleep\s+(\d+)$/i);
      if (sleepMatch) {
        const min = parseInt(sleepMatch[1], 10);
        await pcControl.scheduleShutdown(min * 60);
        await this.sendText(channelId, `💤 Timer activated: PC will shut down in ${min} min. Sweet dreams, choom.`);
        return;
      }

      if (lower === '!cancel') {
        await pcControl.cancelShutdown();
        await this.sendText(channelId, '🚫 Shutdown timer aborted.');
        return;
      }

      const sayMatch = normalized.match(/^!say\s+(.+)$/i);
      if (sayMatch) {
        const phrase = sayMatch[1].trim();
        this.onSay?.(phrase);
        if (this.inVoice) await this.speakInVoice(phrase);
        await this.sendText(channelId, `🗣️ Spoke: "${phrase}"`);
        return;
      }

      if (lower === '!contacts') {
        const entries = Object.entries(this.contacts);
        if (!entries.length) {
          await this.sendText(channelId, '📇 No saved aliases yet. Use `!contact Вася @username` so you can say *"Капри, напиши Васе ..."*!');
        } else {
          const list = entries.map(([k, v]) => `• **${k}** → <@${v}>`).join('\n');
          await this.sendText(channelId, `📇 **Saved Discord contacts:**\n${list}`);
        }
        return;
      }

      const contactMatch = normalized.match(/^!contact\s+(\S+)\s+(.+)$/i);
      if (contactMatch) {
        const alias = contactMatch[1].trim().toLowerCase();
        const rawTarget = contactMatch[2].trim();
        const idMatch = rawTarget.match(/^(?:<@!?(\d+)>|(\d{15,22}))$/);
        if (idMatch) {
          const uid = idMatch[1] || idMatch[2];
          const next = { ...this.contacts, [alias]: uid };
          await this.setConfig({ discordContacts: next });
          this.sendCmd({ cmd: 'set_contacts', contacts: next });
          await this.sendText(channelId, `📇 Saved contact **${alias}** → <@${uid}>! Now you can say *"Капри, напиши ${alias} ..."*.`);
        } else {
          this.sendCmd({ cmd: 'resolve_contact', alias, query: rawTarget, channelId });
        }
        return;
      }

      // Unknown !command in a server channel — ignore so we don't collide with other Discord bots!
      if (!isDm) return;
    }

    // Conversational AI chat (DMs, @Capri mentions, or "Капри ..." in server channels)
    let promptText = cleanText.replace(WAKE_TEXT_RE, '').trim() || cleanText;
    if (!promptText) promptText = 'Hey Capri!';
    if (!isDm && !isOwner) {
      promptText = `[Discord user "${msg.authorName}" says to you]: ${promptText}`;
    }

    this.sendCmd({ cmd: 'typing', channelId });
    try {
      const reply = await this.onChat?.(promptText);
      if (!reply) return;
      await this.sendText(channelId, reply);

      // Voice output: speak directly in Voice Channel if joined, otherwise attach MP3 voice note!
      const synth = await tts.synthesize(reply);
      if (synth?.ok && synth.audio) {
        const tmpFile = path.join(os.tmpdir(), `capri_dc_tts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`);
        fs.writeFileSync(tmpFile, Buffer.from(synth.audio, 'base64'));
        if (this.inVoice) {
          this.sendCmd({ cmd: 'play_vc', file: tmpFile, cleanup: true });
        } else {
          this.sendCmd({ cmd: 'send_file', channelId, file: tmpFile, filename: 'capri_voice.mp3', cleanup: true });
        }
      }
    } catch (err) {
      await this.sendText(channelId, `⚠️ Neural link error: ${err.message}`);
    }
  }

  async sendText(channelId, text) {
    this.sendCmd({ cmd: 'send_message', channelId, text });
  }

  async captureScreen() {
    try {
      const primary = screen.getPrimaryDisplay();
      const k = primary.scaleFactor || 1;
      const size = {
        width: Math.min(1920, Math.round(primary.bounds.width * k)),
        height: Math.min(1080, Math.round(primary.bounds.height * k)),
      };
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: size,
      });
      const src = sources.find((s) => s.display_id === String(primary.id)) || sources[0];
      if (!src || src.thumbnail.isEmpty()) return null;
      return src.thumbnail.toJPEG(85);
    } catch {
      return null;
    }
  }
}

module.exports = CapriDiscordBot;
