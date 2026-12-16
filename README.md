# Capri Desktop — Community Voice, HUD & Discord Edition

> Based on **[mochiiwuff/capri-desktop](https://github.com/mochiiwuff/capri-desktop)** (`v0.5.2`).
> Required Notice: Copyright (c) 2026 mochiiwuff (https://github.com/mochiiwuff/capri-desktop)
> Licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE) — free forever, strictly non-commercial.

An extended community build of **Capri Desktop** adding hands-free voice wake-word control, real-time TTS voice output, a custom Night City Cyberpunk HUD right-click menu with inline sliders, Windows WASAPI desktop/Discord audio loopback, a Discord text + voice channel bot, Focus Mode for gaming, and GPU protection for local Ollama models.

## What's Added on Top of `v0.5.2`

- **Night City Cyberpunk HUD Context Menu (`src/renderer/js/menu.js`, `capri.css`)**
  - Replaces the bright native Windows right-click popup on Capri with a chamfered Night City HUD menu matching Capri's dialogue bubbles (and adapts automatically to `Classic` theme).
  - Compact submenu layout + **live inline neon sliders** for Capri Voice Volume, UI Sound Effects Volume, and Capri Size.
  - Dark native taskbar tray menu (`nativeTheme.themeSource = 'dark'`).
- **Voice Synthesis (TTS) & Audio Routing (`src/main/tts.js`, `src/renderer/js/chat.js`)**
  - Pure-Node Fish Audio API integration (`fishApiKey` pasted right inside Capri's native HUD panel — zero Python required to speak), with automatic free `edge-tts` and Chromium `speechSynthesis` fallback.
  - **Audio device pickers:** select exact Microphone input (`micDevice`), Speaker/Headset output (`ttsOutputDevice` via `setSinkId`), and WASAPI Loopback device (`loopbackDevice`).
  - **Reply Language selector (`replyLang`):** switch Capri's spoken/written replies between `English`, `Russian`, `Auto (match user)`, `French`, `Spanish`, and `Portuguese`.
- **Hybrid Wake-Word Voice Engine (`src/main/voice_engine.py`)**
  - Offline Vosk wake-word detection + dual Google STT (`ru-RU` + `en-US`) verification + non-speech rejection (clicks/coughs/exhales) + automatic native sample-rate resampling (`44.1/48 kHz -> 16 kHz`) for USB/Bluetooth headsets.
  - Built-in 1-click **`Install / Repair Voice Engine`** helper in the Audio menu.
- **PC & Discord Audio Loopback (`src/main/pc_audio_engine.py`, `Ctrl+Alt+L`)**
  - Windows WASAPI Loopback capture (0% GPU, no yellow screen-capture border) with automatic anti-echo muting while Capri speaks.
  - Friends in Discord voice calls can address Capri directly by name; a dedicated tray toggle controls whether PC/Discord voices are chat-only (default) or allowed to trigger PC commands.
  - Rolling audio ring buffer for *"listen to the voice in my head"* reactions.
- **Discord Bot — Text + Voice Channels (`src/main/discord.js`, `src/main/discord_bot.py`)**
  - Supports DMs, `@Capri` mentions, owner-locked PC controls (`!screen`, `!status`, `!lock`, `!mute`, `!vol`, `!sleep`, `!cancel`, `!say`), Voice Channel join/leave (`!join` / `!leave` with `discord.py` + `PyNaCl` + `davey` DAVE E2EE), and voice-to-Discord DM commands (`"message <name> <text>"`, `!contact <alias> @user`).
- **Gaming Focus Mode, Persistent PC Index & GPU Guard**
  - **Focus Mode:** voice commands execute silently without stealing game focus.
  - **Persistent PC Index (`src/main/pc_index.js`):** indexes installed apps, games, shortcuts, and folders for fast fuzzy launching without hitting the LLM.
  - **Ollama GPU Protection:** single-flight abort, immediate abort when closing chat, no eager warm-up on idle open, 90s lightweight health watchdog, and per-provider model memory.

## Running Locally

```bash
npm install
npm start
```

Optional Python dependencies (for voice wake-word, WASAPI loopback, Edge-TTS, and Discord bot):

```bash
pip install -r requirements.txt
```

## Credits & License

- Original project & character animations: **[mochiiwuff/capri-desktop](https://github.com/mochiiwuff/capri-desktop)**
- Capri / Project Capricorn, Cyberpunk: Edgerunners belong to CD PROJEKT RED, Studio Trigger, and Netflix (non-commercial fan project; character assets in `assets/capri/` are not covered by the code license).
- Code license: **[PolyForm Noncommercial License 1.0.0](LICENSE)** (`Required Notice: Copyright (c) 2026 mochiiwuff`).
