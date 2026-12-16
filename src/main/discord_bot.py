# -*- coding: utf-8 -*-
"""
Discord Bot bridge for Capri Desktop (discord.py + DAVE E2EE Voice Channels).
Controlled by src/main/discord.js via line-delimited JSON over stdin/stdout.
Features:
  - Text chat & PC commands in DMs and server channels (mentions or "капри ..." / "!cmd").
  - Joins/leaves Discord Voice Channels (!join / !leave) and speaks Capri's Fish Audio MP3 replies directly in VC.
  - Send DMs or channel messages by voice ("Капри, напиши Диме привет") with Russian dative-case + Cyrillic/Latin fuzzy matching and custom aliases.
  - Emits vc_speaking events so WASAPI loopback (pc_audio_engine.py) mutes itself while Capri talks in VC (anti-echo).
  - Quiet exponential backoff when Discord is unreachable (no log spam when offline).
"""

import sys
import os
import re
import json
import asyncio
import shutil
import difflib
import threading

if hasattr(sys.stdin, 'reconfigure'):
    sys.stdin.reconfigure(encoding='utf-8')
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')
if hasattr(sys.stderr, 'reconfigure'):
    sys.stderr.reconfigure(encoding='utf-8')

try:
    import discord
except ImportError as e:
    print(json.dumps({"event": "error", "message": f"Missing discord.py: {e}"}, ensure_ascii=True), flush=True)
    sys.exit(1)

FFMPEG_EXE = (
    r"C:\ffmpeg\bin\ffmpeg.exe"
    if os.path.exists(r"C:\ffmpeg\bin\ffmpeg.exe")
    else (shutil.which("ffmpeg") or "ffmpeg")
)

CYR_TO_LAT = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e',
    'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm',
    'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u',
    'ф': 'f', 'х': 'h', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'shch',
    'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya',
}

PHONETIC_SUBS = [
    ('кс', 'x'), ('алекс', 'alex'), ('макс', 'max'), ('окс', 'ox'),
    ('дж', 'j'), ('кв', 'q'), ('в', 'w'),
]


def emit(obj):
    try:
        print(json.dumps(obj, ensure_ascii=True), flush=True)
    except Exception:
        pass


def norm_str(s: str) -> str:
    return re.sub(r'[^a-zа-яё0-9]+', '', (s or '').lower().replace('ё', 'е'))


def translit_variants(s: str) -> set:
    n = norm_str(s)
    if not n:
        return set()
    out = {n}
    # Strip Russian dative/accusative case endings for better stem matching ("диме" -> "дим", "максу" -> "макс")
    stems = {n}
    for suf in ('ому', 'ему', 'ами', 'ями', 'ам', 'ям', 'ею', 'ою', 'ой', 'ей', 'ом', 'ем', 'у', 'ю', 'е', 'и', 'а', 'я'):
        if len(n) - len(suf) >= 3 and n.endswith(suf):
            stems.add(n[:-len(suf)])
    out |= stems
    # Transliterate Cyrillic stems to Latin variants
    for st in list(stems):
        lat = ''.join(CYR_TO_LAT.get(ch, ch) for ch in st)
        if lat:
            out.add(lat)
            out.add(lat.replace('ks', 'x'))
            out.add(lat.replace('v', 'w'))
            out.add(lat.replace('kh', 'h'))
            out.add(lat.replace('y', 'i'))
    return {v for v in out if len(v) >= 2}


def match_score(query: str, candidate: str) -> float:
    q_vars = translit_variants(query)
    c_vars = translit_variants(candidate)
    if not q_vars or not c_vars:
        return 0.0
    best = 0.0
    for q in q_vars:
        for c in c_vars:
            if q == c:
                return 1.0
            if len(q) >= 3 and (c.startswith(q) or q.startswith(c)):
                ratio = min(len(q), len(c)) / max(len(q), len(c))
                best = max(best, 0.84 + 0.14 * ratio)
            elif len(q) >= 3 and q in c:
                best = max(best, 0.78)
            else:
                r = difflib.SequenceMatcher(None, q, c).ratio()
                if r > best:
                    best = r
    return best


class CapriDiscordClient(discord.Client):
    def __init__(self, *args, contacts=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.voice_client_active = None
        self.vc_queue = asyncio.Queue()
        self.vc_worker_task = None
        self.cmd_queue = asyncio.Queue()
        self.cmd_worker_task = None
        self.contacts = dict(contacts or {})  # { alias_lower: user_id_str }
        self.seen_users = {}  # { user_id_str: discord.User }

    async def setup_hook(self):
        self.vc_worker_task = asyncio.create_task(self._vc_worker())
        self.cmd_worker_task = asyncio.create_task(self._cmd_worker())

    async def on_ready(self):
        emit({
            "event": "ready",
            "user": str(self.user),
            "userId": str(self.user.id),
            "guilds": len(self.guilds),
            "membersIntent": bool(self.intents.members),
        })

    async def on_message(self, message: discord.Message):
        if message.author.bot:
            return
        if self.user and message.author.id == self.user.id:
            return

        self.seen_users[str(message.author.id)] = message.author

        is_dm = isinstance(message.channel, discord.DMChannel)
        mentioned = bool(self.user and self.user in message.mentions)
        content = (message.content or "").strip()

        clean_content = content
        if self.user:
            clean_content = clean_content.replace(f"<@{self.user.id}>", "").replace(f"<@!{self.user.id}>", "").strip()

        author_vc_id = None
        if isinstance(message.author, discord.Member) and message.author.voice and message.author.voice.channel:
            author_vc_id = str(message.author.voice.channel.id)

        mentions_list = [
            {"id": str(u.id), "name": u.display_name}
            for u in message.mentions
            if not self.user or u.id != self.user.id
        ]

        emit({
            "event": "message",
            "messageId": str(message.id),
            "channelId": str(message.channel.id),
            "guildId": str(message.guild.id) if message.guild else None,
            "authorId": str(message.author.id),
            "authorName": message.author.display_name,
            "isDm": is_dm,
            "mentioned": mentioned,
            "mentions": mentions_list,
            "content": content,
            "cleanContent": clean_content,
            "authorVoiceChannelId": author_vc_id,
            "inVoice": self.is_in_voice(),
        })

    def is_in_voice(self) -> bool:
        vc = self.voice_client_active
        if vc and vc.is_connected():
            return True
        for v in self.voice_clients:
            if v.is_connected():
                self.voice_client_active = v
                return True
        return False

    async def _vc_worker(self):
        while True:
            item = await self.vc_queue.get()
            file_path = item.get("file")
            cleanup = bool(item.get("cleanup", True))
            try:
                if not file_path or not os.path.exists(file_path):
                    continue
                if not self.is_in_voice():
                    continue
                vc = self.voice_client_active
                if not vc or not vc.is_connected():
                    continue

                while vc.is_playing():
                    await asyncio.sleep(0.1)

                done_ev = asyncio.Event()
                loop = asyncio.get_running_loop()

                def after_play(err):
                    if err:
                        emit({"event": "vc_error", "message": str(err)})
                    loop.call_soon_threadsafe(done_ev.set)

                emit({"event": "vc_speaking", "on": True})
                try:
                    source = discord.FFmpegPCMAudio(file_path, executable=FFMPEG_EXE)
                    vc.play(source, after=after_play)
                    await asyncio.wait_for(done_ev.wait(), timeout=60.0)
                finally:
                    emit({"event": "vc_speaking", "on": False})
            except Exception as e:
                emit({"event": "vc_speaking", "on": False})
                emit({"event": "vc_error", "message": str(e)})
            finally:
                if cleanup and file_path:
                    try:
                        os.remove(file_path)
                    except Exception:
                        pass

    async def _cmd_worker(self):
        while True:
            cmd = await self.cmd_queue.get()
            try:
                await self._handle_cmd(cmd)
            except Exception as e:
                emit({"event": "cmd_error", "cmd": cmd.get("cmd"), "message": str(e)})

    async def _get_channel(self, channel_id: str):
        cid = int(channel_id)
        ch = self.get_channel(cid)
        if ch is None:
            ch = await self.fetch_channel(cid)
        return ch

    async def _find_user(self, target: str):
        """Find a Discord user by explicit ID, custom contact alias, or fuzzy display_name/username across all guilds."""
        raw_t = (target or "").strip()
        if not raw_t:
            return None

        # 0. Raw numeric Discord user ID
        if re.fullmatch(r'\d{15,22}', raw_t):
            uid = int(raw_t)
            u = self.get_user(uid) or await self.fetch_user(uid)
            if u:
                return u

        # 1. Custom saved aliases in config.json (`discordContacts`)
        best_alias_score = 0.0
        best_alias_uid = None
        for alias, uid in self.contacts.items():
            sc = match_score(raw_t, alias)
            if sc > best_alias_score:
                best_alias_score = sc
                best_alias_uid = str(uid).strip()
        if best_alias_uid and best_alias_score >= 0.72:
            try:
                u = self.get_user(int(best_alias_uid)) or await self.fetch_user(int(best_alias_uid))
                if u:
                    return u
            except Exception:
                pass

        # 2. Gather candidate users from all shared guilds + seen_users
        candidates = {}
        for g in self.guilds:
            for m in g.members:
                if m.bot:
                    continue
                candidates[str(m.id)] = m
            # Also try guild member query API if intents.members was disabled!
            if not self.intents.members:
                for q in list(translit_variants(raw_t))[:3]:
                    try:
                        found = await g.query_members(query=q, limit=5)
                        for m in found:
                            if not m.bot:
                                candidates[str(m.id)] = m
                    except Exception:
                        pass
        for uid, u in self.seen_users.items():
            if not getattr(u, 'bot', False) and uid not in candidates:
                candidates[uid] = u

        best_user = None
        best_score = 0.0
        for u in candidates.values():
            names = [getattr(u, 'display_name', ''), getattr(u, 'global_name', '') or '', getattr(u, 'name', '')]
            sc = max((match_score(raw_t, n) for n in names if n), default=0.0)
            if sc > best_score:
                best_score = sc
                best_user = u

        if best_user and best_score >= 0.66:
            return best_user
        return None

    async def _find_text_channel(self, target: str):
        raw_t = (target or "").strip()
        best_ch = None
        best_score = 0.0
        for g in self.guilds:
            for ch in g.text_channels:
                perms = ch.permissions_for(g.me) if g.me else None
                if perms and not perms.send_messages:
                    continue
                if not raw_t:
                    # Default general channel if user just said "напиши на сервер ..."
                    if ch.name.lower() in ('general', 'общий', 'основной', 'чат', 'main', 'chat'):
                        return ch
                    if best_ch is None:
                        best_ch = ch
                    continue
                sc = match_score(raw_t, ch.name)
                if sc > best_score:
                    best_score = sc
                    best_ch = ch
        if not raw_t:
            return best_ch
        return best_ch if best_score >= 0.62 else None

    async def _handle_cmd(self, cmd: dict):
        c = cmd.get("cmd")
        if c == "resolve_contact":
            alias = str(cmd.get("alias") or "").strip().lower()
            query = str(cmd.get("query") or "").strip().lstrip('@')
            reply_ch_id = cmd.get("channelId")
            user = await self._find_user(query)
            if user:
                self.contacts[alias] = str(user.id)
                emit({"event": "contact_resolved", "alias": alias, "userId": str(user.id), "name": user.display_name, "channelId": reply_ch_id})
            else:
                if reply_ch_id:
                    ch = await self._get_channel(reply_ch_id)
                    await ch.send(f"❌ Couldn't find `{query}` on any shared server. Pick them from the `@` mention popup or pass their numeric User ID: `!contact {alias} 123456789012345678`")
            return

        if c == "set_contacts":
            self.contacts = dict(cmd.get("contacts") or {})
            return

        if c == "send_message":
            ch = await self._get_channel(cmd["channelId"])
            text = str(cmd.get("text") or "")[:1950]
            if text:
                await ch.send(text)

        elif c == "dm_user":
            req_id = cmd.get("reqId")
            target = (cmd.get("target") or "").strip()
            message_text = str(cmd.get("message") or "").strip()[:1950]
            is_channel = bool(cmd.get("isChannel"))
            if not message_text:
                emit({"event": "dm_result", "reqId": req_id, "ok": False, "error": "empty_message"})
                return

            if is_channel:
                ch = await self._find_text_channel(target)
                if not ch:
                    emit({"event": "dm_result", "reqId": req_id, "ok": False, "error": "not_found", "target": target})
                    return
                try:
                    await ch.send(message_text)
                    emit({"event": "dm_result", "reqId": req_id, "ok": True, "kind": "channel", "name": f"#{ch.name}", "message": message_text})
                except Exception as e:
                    emit({"event": "dm_result", "reqId": req_id, "ok": False, "error": str(e), "target": target})
                return

            user = await self._find_user(target)
            if not user:
                # Fallback: check if target is actually a text channel name
                ch = await self._find_text_channel(target)
                if ch:
                    try:
                        await ch.send(message_text)
                        emit({"event": "dm_result", "reqId": req_id, "ok": True, "kind": "channel", "name": f"#{ch.name}", "message": message_text})
                        return
                    except Exception:
                        pass
                emit({
                    "event": "dm_result",
                    "reqId": req_id,
                    "ok": False,
                    "error": "not_found",
                    "target": target,
                    "membersIntent": bool(self.intents.members),
                })
                return

            try:
                await user.send(message_text)
                emit({"event": "dm_result", "reqId": req_id, "ok": True, "kind": "dm", "name": user.display_name, "userId": str(user.id), "message": message_text})
            except discord.Forbidden:
                emit({"event": "dm_result", "reqId": req_id, "ok": False, "error": "dm_closed", "name": user.display_name})
            except Exception as e:
                emit({"event": "dm_result", "reqId": req_id, "ok": False, "error": str(e), "name": user.display_name})

        elif c == "typing":
            ch = await self._get_channel(cmd["channelId"])
            await ch.typing()

        elif c == "send_file":
            ch = await self._get_channel(cmd["channelId"])
            file_path = cmd.get("file")
            filename = cmd.get("filename") or (os.path.basename(file_path) if file_path else "file.bin")
            caption = cmd.get("caption") or None
            cleanup = bool(cmd.get("cleanup", True))
            try:
                if file_path and os.path.exists(file_path):
                    await ch.send(content=caption, file=discord.File(file_path, filename=filename))
            finally:
                if cleanup and file_path:
                    try:
                        os.remove(file_path)
                    except Exception:
                        pass

        elif c == "join_vc":
            vc_id = cmd.get("voiceChannelId")
            reply_ch_id = cmd.get("channelId")
            if not vc_id:
                if reply_ch_id:
                    ch = await self._get_channel(reply_ch_id)
                    await ch.send("❌ Join a voice channel first, choom, then call `!join`.")
                return
            try:
                target = await self._get_channel(vc_id)
                if self.voice_client_active and self.voice_client_active.is_connected():
                    if self.voice_client_active.channel.id != target.id:
                        await self.voice_client_active.move_to(target)
                else:
                    self.voice_client_active = await target.connect(timeout=15.0, reconnect=True)
                emit({"event": "vc_state", "inVoice": True, "channel": target.name})
                if reply_ch_id:
                    ch = await self._get_channel(reply_ch_id)
                    await ch.send(f"🎙️ Jacked into **{target.name}**! Talk to me or type here and I'll speak right in voice.")
            except Exception as e:
                emit({"event": "vc_state", "inVoice": False})
                if reply_ch_id:
                    ch = await self._get_channel(reply_ch_id)
                    await ch.send(f"⚠️ Couldn't join voice channel: {e}")

        elif c == "leave_vc":
            reply_ch_id = cmd.get("channelId")
            disconnected = False
            for vc in list(self.voice_clients):
                try:
                    await vc.disconnect(force=True)
                    disconnected = True
                except Exception:
                    pass
            self.voice_client_active = None
            emit({"event": "vc_state", "inVoice": False, "channel": None})
            if reply_ch_id:
                ch = await self._get_channel(reply_ch_id)
                await ch.send("👋 Jacked out of voice." if disconnected else "I'm not in a voice channel right now.")

        elif c == "play_vc":
            await self.vc_queue.put({
                "file": cmd.get("file"),
                "cleanup": cmd.get("cleanup", True),
            })

        elif c == "stop":
            for vc in list(self.voice_clients):
                try:
                    await vc.disconnect(force=True)
                except Exception:
                    pass
            await self.close()


def main():
    token = os.environ.get("CAPRI_DISCORD_TOKEN", "").strip()
    if not token and len(sys.argv) > 1:
        token = sys.argv[1].strip()
    if not token:
        emit({"event": "error", "message": "CAPRI_DISCORD_TOKEN not provided"})
        sys.exit(1)

    initial_contacts = {}
    try:
        raw_c = os.environ.get("CAPRI_DISCORD_CONTACTS", "").strip()
        if raw_c:
            initial_contacts = json.loads(raw_c)
    except Exception:
        initial_contacts = {}

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    current_client = {"ref": None}
    stop_flag = {"on": False}

    def stdin_reader():
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
            except Exception:
                continue
            if cmd.get("cmd") == "stop":
                stop_flag["on"] = True
            if cmd.get("cmd") == "set_contacts":
                initial_contacts.clear()
                initial_contacts.update(cmd.get("contacts") or {})
            cl = current_client["ref"]
            if cl is not None:
                try:
                    loop.call_soon_threadsafe(cl.cmd_queue.put_nowait, cmd)
                except Exception:
                    pass
            if stop_flag["on"]:
                break

    threading.Thread(target=stdin_reader, daemon=True).start()

    async def runner():
        backoff = [5, 15, 30, 60]
        attempt = 0
        last_err = ""
        use_members_intent = True

        while not stop_flag["on"]:
            intents = discord.Intents.default()
            intents.message_content = True
            intents.members = use_members_intent
            intents.guilds = True
            intents.guild_messages = True
            intents.dm_messages = True
            intents.voice_states = True

            client = CapriDiscordClient(intents=intents, contacts=initial_contacts)
            current_client["ref"] = client
            try:
                await client.start(token)
                break
            except discord.LoginFailure as e:
                emit({"event": "auth_error", "message": f"Invalid Discord bot token: {e}"})
                break
            except discord.PrivilegedIntentsRequired:
                if use_members_intent:
                    # Gracefully retry without Server Members Intent (still works via Message Content Intent + !contact aliases!)
                    use_members_intent = False
                    emit({"event": "info", "message": "Server Members Intent is off in Developer Portal; running with Message Content Intent only (enable Server Members Intent for full nickname lookup)."})
                    try:
                        await client.close()
                    except Exception:
                        pass
                    continue
                emit({"event": "intents_error", "message": "Enable 'Message Content Intent' (and optionally 'Server Members Intent') in Discord Developer Portal -> Bot -> Privileged Gateway Intents."})
                break
            except Exception as e:
                err_s = str(e)
                wait_s = backoff[min(attempt, len(backoff) - 1)]
                attempt += 1
                if err_s != last_err:
                    last_err = err_s
                    emit({"event": "offline", "message": f"Discord unreachable ({err_s}) — retrying in {wait_s}s"})
                try:
                    await client.close()
                except Exception:
                    pass
                await asyncio.sleep(wait_s)

    try:
        loop.run_until_complete(runner())
    except KeyboardInterrupt:
        pass
    finally:
        try:
            loop.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
