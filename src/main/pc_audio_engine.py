# -*- coding: utf-8 -*-
"""
Windows WASAPI Loopback audio listener for Capri Desktop.
Captures system / Discord audio (no video capture, no yellow border, 0% GPU).
Supports two modes:
  1. Daemon mode (default):
     - Continuously monitors Windows default audio output via WASAPI loopback.
     - Detects wake-word ("Капри" / "Capri") spoken by friends in Discord or on PC audio.
     - Maintains a 14-second rolling ring buffer of recent PC audio for
       "Капри, послушай голос в моей голове" requests.
     - Accepts JSON commands on stdin:
         {"cmd": "mute", "on": true|false}       (anti-echo while Capri speaks)
         {"cmd": "listen_once", "reqId": "..."}  (transcribe recent buffer or listen live)
         {"cmd": "stop"}
     - Automatically reconnects if the Windows default playback device changes.
  2. One-shot mode (--once):
     - Immediately records up to ~6.5s of system audio (fast startup, no Vosk load),
       transcribes via dual Google STT (ru-RU + en-US), prints JSON result and exits.
"""

import sys
import os
import json
import queue
import re
import time
import threading
import collections
import concurrent.futures
import numpy as np

if hasattr(sys.stdin, 'reconfigure'):
    sys.stdin.reconfigure(encoding='utf-8')
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')
if hasattr(sys.stderr, 'reconfigure'):
    sys.stderr.reconfigure(encoding='utf-8')

try:
    import pyaudiowpatch as pyaudio
    import speech_recognition as sr
except ImportError as e:
    print(json.dumps({"event": "error", "message": f"Missing library: {e}"}, ensure_ascii=True), flush=True)
    sys.exit(1)

SAMPLE_RATE = 16000
BLOCK_SAMPLES = 2048  # 128ms at 16 kHz

WAKE_STRICT_VOSK_PATTERN = re.compile(
    r'\b(?:эй\s+|хей\s+|окей\s+)?капри\b',
    re.IGNORECASE
)

WAKE_DIRECT_PATTERN = re.compile(
    r'(?:^|[\s,.:!?])(?:эй\s+|хей\s+|hey\s+|ok\s+|окей\s+|hi\s+)?(?:капри|capri|capry|кэпри|кабри|копри|капре|капры|капра|каприс|капричка|капрей|капрю)(?:$|[\s,.:!?])',
    re.IGNORECASE
)

WAKE_FUZZY_START_PATTERN = re.compile(
    r'^\s*(?:эй\s+|хей\s+|hey\s+|ok\s+|окей\s+)?(?:капли|камри|капает|каприз|карри|капи|capree|kopri)(?:$|[\s,.:!?])',
    re.IGNORECASE
)


def emit(obj):
    print(json.dumps(obj, ensure_ascii=True), flush=True)


def downsample_to_16k_mono(raw_bytes: bytes, src_rate: int, src_channels: int) -> bytes:
    """Fast int16 stereo/multi-channel -> mono 16 kHz int16 PCM converter."""
    if not raw_bytes:
        return b''
    samples = np.frombuffer(raw_bytes, dtype=np.int16)
    if src_channels > 1:
        usable = (len(samples) // src_channels) * src_channels
        if usable == 0:
            return b''
        samples = samples[:usable].reshape(-1, src_channels).astype(np.float32).mean(axis=1)
    else:
        samples = samples.astype(np.float32)

    if len(samples) == 0:
        return b''

    if src_rate != SAMPLE_RATE:
        out_len = max(1, int(round(len(samples) * SAMPLE_RATE / float(src_rate))))
        x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
        x_new = np.linspace(0.0, 1.0, out_len, endpoint=False)
        samples = np.interp(x_new, x_old, samples)

    return np.clip(samples, -32768, 32767).astype(np.int16).tobytes()


def calc_rms(pcm_bytes: bytes) -> float:
    data_np = np.frombuffer(pcm_bytes, dtype=np.int16)
    if len(data_np) == 0:
        return 0.0
    return float(np.sqrt(np.mean(data_np.astype(np.float32) ** 2)))


def has_wake_call(text: str) -> bool:
    if not text:
        return False
    t = text.strip()
    return bool(WAKE_DIRECT_PATTERN.search(t) or WAKE_FUZZY_START_PATTERN.search(t))


def clean_wake_prefix(text: str) -> str:
    cleaned = re.sub(
        r'^(?:hey\s+capri|ok\s+capri|hi\s+capri|эй\s+капри|хей\s+капри|окей\s+капри|капричка|каприз|капри|капли|камри|кэпри|кабри|карри|капре|капры|копри|капра|каприс|капает|капрей|капрю|капи|capry|capree|capri)[,\s.:!?]*',
        '',
        text,
        flags=re.IGNORECASE
    ).strip()
    cleaned = re.sub(
        r'[,\s.:!?]*(?:hey\s+capri|ok\s+capri|hi\s+capri|эй\s+капри|хей\s+капри|окей\s+капри|капричка|каприз|капри|кэпри|кабри|капре|капры|копри|капра|каприс|капрей|капрю|capry|capree|capri)$',
        '',
        cleaned,
        flags=re.IGNORECASE
    ).strip()
    return cleaned


def is_likely_speech(pcm_bytes: bytes, threshold: float = 55.0) -> bool:
    samples = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32)
    if len(samples) < SAMPLE_RATE * 0.25:
        return False
    win = 800  # 50ms
    n_wins = len(samples) // win
    if n_wins < 4:
        return False
    active = 0
    zcr_vals = []
    for i in range(n_wins):
        seg = samples[i * win:(i + 1) * win]
        rms = float(np.sqrt(np.mean(seg * seg)))
        if rms >= threshold:
            active += 1
            zcr = float(np.mean(np.abs(np.diff(np.signbit(seg)))))
            zcr_vals.append(zcr)
    if active < 4:
        return False
    if zcr_vals:
        avg_zcr = sum(zcr_vals) / len(zcr_vals)
        if avg_zcr < 0.01 or avg_zcr > 0.50:
            return False
    return True


def recognize_dual(pcm_bytes: bytes, sr_recognizer, fallback_vosk=None, timeout_sec: float = 4.2):
    """Dual Google STT (ru-RU + en-US) returning (best_text, ru_text, en_text, google_reachable)."""
    if not pcm_bytes or len(pcm_bytes) < SAMPLE_RATE * 2 * 0.25:
        return '', '', '', True

    audio_data = sr.AudioData(pcm_bytes, SAMPLE_RATE, 2)

    def query(lang):
        try:
            res = sr_recognizer.recognize_google(audio_data, language=lang, with_confidence=True)
            return ("ok", res)
        except sr.UnknownValueError:
            return ("unknown", None)
        except Exception:
            return ("neterr", None)

    ru_status, ru_res = ("neterr", None)
    en_status, en_res = ("neterr", None)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        f_ru = ex.submit(query, "ru-RU")
        f_en = ex.submit(query, "en-US")
        try:
            ru_status, ru_res = f_ru.result(timeout=timeout_sec)
        except Exception:
            pass
        try:
            en_status, en_res = f_en.result(timeout=timeout_sec)
        except Exception:
            pass

    google_reachable = (ru_status in ("ok", "unknown")) or (en_status in ("ok", "unknown"))
    ru_text = ru_res[0] if ru_res else ''
    en_text = en_res[0] if en_res else ''

    best = ''
    if ru_res and not en_res:
        best = ru_text
    elif en_res and not ru_res:
        best = en_text
    elif ru_res and en_res:
        c_ru = ru_res[1] if ru_res[1] is not None else 0.5
        c_en = en_res[1] if en_res[1] is not None else 0.5
        if has_wake_call(ru_text) and not has_wake_call(en_text):
            best = ru_text
        elif has_wake_call(en_text) and not has_wake_call(ru_text):
            best = en_text
        elif c_en > c_ru + 0.15:
            best = en_text
        else:
            best = ru_text

    if not best and fallback_vosk is not None and not google_reachable:
        try:
            fallback_vosk.Reset()
            fallback_vosk.AcceptWaveform(pcm_bytes)
            vres = json.loads(fallback_vosk.FinalResult())
            best = vres.get("text", "")
        except Exception:
            best = ''

    return best.strip(), ru_text.strip(), en_text.strip(), google_reachable


def get_loopback_device(pa: pyaudio.PyAudio):
    wanted = os.environ.get("CAPRI_LOOPBACK_DEVICE", "").strip().lower()
    if wanted:
        try:
            for d in pa.get_loopback_device_info_generator():
                name = str(d.get("name", "")).strip().lower()
                if name == wanted or wanted in name:
                    return d
        except Exception:
            pass
    return pa.get_default_wasapi_loopback()


def run_once(max_seconds: float = 6.5):
    """Fast one-shot capture from Windows WASAPI loopback without loading Vosk."""
    sr_rec = sr.Recognizer()
    frames_16k = []
    speech_seen = False
    last_voice = time.time()
    start_t = time.time()
    peak_rms = 0.0

    try:
        with pyaudio.PyAudio() as pa:
            dev = get_loopback_device(pa)
            src_rate = int(dev["defaultSampleRate"])
            src_ch = max(1, int(dev["maxInputChannels"]))
            chunk_frames = max(512, int(src_rate * 0.10))

            q = queue.Queue()

            def cb(in_data, frame_count, time_info, status):
                q.put(in_data)
                return (None, pyaudio.paContinue)

            stream = pa.open(
                format=pyaudio.paInt16,
                channels=src_ch,
                rate=src_rate,
                input=True,
                input_device_index=int(dev["index"]),
                frames_per_buffer=chunk_frames,
                stream_callback=cb,
            )
            stream.start_stream()
            try:
                while True:
                    now = time.time()
                    elapsed = now - start_t
                    if elapsed >= max_seconds:
                        break
                    if speech_seen and (now - last_voice >= 1.35) and elapsed >= 2.0:
                        break
                    try:
                        raw = q.get(timeout=0.15)
                    except queue.Empty:
                        continue
                    pcm16 = downsample_to_16k_mono(raw, src_rate, src_ch)
                    if not pcm16:
                        continue
                    rms = calc_rms(pcm16)
                    if rms > peak_rms:
                        peak_rms = rms
                    if rms >= 55.0:
                        speech_seen = True
                        last_voice = time.time()
                    if speech_seen or len(frames_16k) < 12:
                        frames_16k.append(pcm16)
            finally:
                try:
                    stream.stop_stream()
                    stream.close()
                except Exception:
                    pass
    except Exception as e:
        emit({"event": "listen_once_result", "ok": False, "error": str(e), "text": "", "silent": True})
        return

    all_pcm = b''.join(frames_16k)
    if not speech_seen or peak_rms < 55.0 or not is_likely_speech(all_pcm, threshold=48.0):
        emit({"event": "listen_once_result", "ok": True, "text": "", "silent": True})
        return

    text, _, _, _ = recognize_dual(all_pcm, sr_rec, fallback_vosk=None, timeout_sec=5.0)
    emit({"event": "listen_once_result", "ok": True, "text": text, "silent": not bool(text)})


def load_vosk_model():
    import vosk
    vosk.SetLogLevel(-1)
    env_model = os.environ.get("CAPRI_VOSK_MODEL", "").strip()
    script_dir = os.path.dirname(os.path.abspath(__file__))
    candidates = [
        env_model,
        os.path.normpath(os.path.join(script_dir, "..", "..", "..", "vosk-model-small-ru-0.22")),
        os.path.normpath(os.path.join(script_dir, "..", "..", "vosk-model-small-ru-0.22")),
    ]
    for c in candidates:
        if c and os.path.isdir(c):
            return vosk.Model(model_path=c)
    return vosk.Model(lang="ru")


def run_daemon():
    import vosk
    vosk.SetLogLevel(-1)

    try:
        model = load_vosk_model()
    except Exception as e:
        emit({"event": "error", "message": f"Vosk model load failed: {e}"})
        return

    wake_grammar = json.dumps([
        "капри", "эй капри", "хей капри", "окей капри",
        "капли", "кафе", "кофе", "карта", "какой", "как", "кто", "что", "где", "когда",
        "да", "нет", "привет", "пока", "надо", "просто", "теперь", "там", "ещё",
        "один", "можно", "хорошо", "спасибо", "блин", "очень", "меня", "тебя",
        "будет", "если", "тоже", "много", "дней", "нормально", "потом", "давай",
        "погнали", "смотреть", "играть", "слышишь", "слушай", "[unk]"
    ], ensure_ascii=False)

    recognizer = vosk.KaldiRecognizer(model, float(SAMPLE_RATE), wake_grammar)
    recognizer.SetWords(True)
    fallback_recognizer = vosk.KaldiRecognizer(model, float(SAMPLE_RATE))
    sr_recognizer = sr.Recognizer()

    state = {
        "muted": False,
        "mute_until": 0.0,
        "stop": False,
        "listen_req": None,  # {"reqId": str, "deadline": float, "frames": list, "speech_seen": bool, "last_voice": float}
    }
    state_lock = threading.Lock()

    # Rolling ~14s buffer of 16kHz PCM (~110 chunks of 128ms) for "послушай голос в моей голове"
    ring_frames = collections.deque(maxlen=110)

    def handle_listen_once_request(req_id: str):
        # First check if recent ~10s of ring buffer already contains speech!
        with state_lock:
            recent = list(ring_frames)[-80:]  # last ~10s
        recent_pcm = b''.join(recent)
        if recent_pcm and is_likely_speech(recent_pcm, threshold=52.0):
            # Take up to last 9 seconds so Google STT stays fast and accurate
            clipped = recent_pcm[-(SAMPLE_RATE * 2 * 9):]
            text, _, _, _ = recognize_dual(clipped, sr_recognizer, fallback_vosk=fallback_recognizer, timeout_sec=5.0)
            if text:
                emit({"event": "listen_once_result", "reqId": req_id, "ok": True, "text": text, "silent": False, "fromBuffer": True})
                return

        # Otherwise listen live for up to 5.5 seconds
        with state_lock:
            state["listen_req"] = {
                "reqId": req_id,
                "start": time.time(),
                "deadline": time.time() + 5.5,
                "frames": [],
                "speech_seen": False,
                "last_voice": time.time(),
            }

    def stdin_reader():
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
            except Exception:
                continue
            c = cmd.get("cmd")
            if c == "mute":
                on = bool(cmd.get("on"))
                with state_lock:
                    state["muted"] = on
                    if not on:
                        state["mute_until"] = time.time() + 0.9
            elif c == "listen_once":
                req_id = str(cmd.get("reqId") or "")
                threading.Thread(target=handle_listen_once_request, args=(req_id,), daemon=True).start()
            elif c == "stop":
                with state_lock:
                    state["stop"] = True
                break

    threading.Thread(target=stdin_reader, daemon=True).start()

    preroll_blocks = collections.deque(maxlen=16)
    rms_window = collections.deque(maxlen=8)
    in_wake_mode = False
    command_frames = []
    wake_time = 0.0
    last_voice_time = 0.0
    speech_detected = False
    cooldown_until = 0.0
    vosk_wake_conf = 0.0
    pcm_accum = bytearray()

    emit({"event": "ready", "samplerate": SAMPLE_RATE})

    while True:
        with state_lock:
            if state["stop"]:
                break

        try:
            with pyaudio.PyAudio() as pa:
                dev = get_loopback_device(pa)
                dev_name = dev["name"]
                src_rate = int(dev["defaultSampleRate"])
                src_ch = max(1, int(dev["maxInputChannels"]))
                chunk_frames = max(512, int(src_rate * 0.08))
                emit({"event": "device", "name": dev_name, "rate": src_rate, "channels": src_ch})

                audio_q = queue.Queue(maxsize=64)

                def audio_cb(in_data, frame_count, time_info, status):
                    try:
                        audio_q.put_nowait(in_data)
                    except queue.Full:
                        pass
                    return (None, pyaudio.paContinue)

                stream = pa.open(
                    format=pyaudio.paInt16,
                    channels=src_ch,
                    rate=src_rate,
                    input=True,
                    input_device_index=int(dev["index"]),
                    frames_per_buffer=chunk_frames,
                    stream_callback=audio_cb,
                )
                stream.start_stream()
                last_dev_check = time.time()

                try:
                    while True:
                        with state_lock:
                            if state["stop"]:
                                return

                        now = time.time()
                        # Check every 4 seconds if Windows default playback device changed
                        if now - last_dev_check >= 4.0:
                            last_dev_check = now
                            try:
                                cur_dev = get_loopback_device(pa)
                                if cur_dev["name"] != dev_name:
                                    emit({"event": "reconnecting", "reason": "default_device_changed", "to": cur_dev["name"]})
                                    break
                            except Exception:
                                break

                        # Finalize active live listen_once request on timeout/silence
                        finish_req = None
                        with state_lock:
                            lr = state["listen_req"]
                            if lr is not None:
                                elapsed = now - lr["start"]
                                if now >= lr["deadline"] or (lr["speech_seen"] and (now - lr["last_voice"] >= 1.35) and elapsed >= 1.8):
                                    finish_req = lr
                                    state["listen_req"] = None
                        if finish_req is not None:
                            def _finalize(req_obj):
                                pcm = b''.join(req_obj["frames"])
                                if not req_obj["speech_seen"] or not is_likely_speech(pcm, threshold=48.0):
                                    emit({"event": "listen_once_result", "reqId": req_obj["reqId"], "ok": True, "text": "", "silent": True})
                                    return
                                txt, _, _, _ = recognize_dual(pcm, sr_recognizer, fallback_vosk=fallback_recognizer, timeout_sec=5.0)
                                emit({"event": "listen_once_result", "reqId": req_obj["reqId"], "ok": True, "text": txt, "silent": not bool(txt)})
                            threading.Thread(target=_finalize, args=(finish_req,), daemon=True).start()

                        try:
                            raw = audio_q.get(timeout=0.2)
                        except queue.Empty:
                            continue

                        with state_lock:
                            is_muted = state["muted"] or (now < state["mute_until"])

                        if is_muted:
                            pcm_accum.clear()
                            recognizer.Reset()
                            in_wake_mode = False
                            command_frames = []
                            continue

                        pcm16 = downsample_to_16k_mono(raw, src_rate, src_ch)
                        if not pcm16:
                            continue
                        pcm_accum.extend(pcm16)

                        # Process in clean 128ms (2048-sample = 4096-byte) blocks
                        block_bytes = BLOCK_SAMPLES * 2
                        while len(pcm_accum) >= block_bytes:
                            data = bytes(pcm_accum[:block_bytes])
                            del pcm_accum[:block_bytes]
                            rms = calc_rms(data)
                            now = time.time()

                            with state_lock:
                                ring_frames.append(data)
                                lr = state["listen_req"]
                                if lr is not None:
                                    if rms >= 55.0:
                                        lr["speech_seen"] = True
                                        lr["last_voice"] = now
                                    if lr["speech_seen"] or len(lr["frames"]) < 10:
                                        lr["frames"].append(data)

                            if now < cooldown_until:
                                recognizer.Reset()
                                continue

                            if not in_wake_mode:
                                preroll_blocks.append(data)
                                rms_window.append(rms)

                                wake_spotted = False
                                spotted_conf = 0.0
                                if recognizer.AcceptWaveform(data):
                                    res = json.loads(recognizer.Result())
                                    text = res.get("text", "")
                                    if text and WAKE_STRICT_VOSK_PATTERN.search(text):
                                        words_info = res.get("result", [])
                                        confs = [w.get("conf", 0.0) for w in words_info if w.get("word", "").lower() == "капри"]
                                        spotted_conf = max(confs) if confs else 0.75
                                        if spotted_conf >= 0.70:
                                            wake_spotted = True
                                else:
                                    partial = json.loads(recognizer.PartialResult()).get("partial", "")
                                    if partial and WAKE_STRICT_VOSK_PATTERN.search(partial):
                                        spotted_conf = 0.72
                                        wake_spotted = True

                                if wake_spotted and (max(rms_window) if rms_window else rms) >= 65.0:
                                    in_wake_mode = True
                                    wake_time = now
                                    last_voice_time = now
                                    speech_detected = False
                                    vosk_wake_conf = spotted_conf
                                    command_frames = list(preroll_blocks)
                                    recognizer.Reset()
                            else:
                                command_frames.append(data)
                                if rms >= 65.0:
                                    speech_detected = True
                                    last_voice_time = now

                                elapsed = now - wake_time
                                silence_dur = now - last_voice_time
                                done = (
                                    (speech_detected and silence_dur >= 1.30 and elapsed >= 1.4)
                                    or (not speech_detected and elapsed >= 2.6)
                                    or elapsed >= 8.5
                                )
                                if done:
                                    in_wake_mode = False
                                    all_pcm = b''.join(command_frames)
                                    command_frames = []
                                    preroll_blocks.clear()

                                    if not is_likely_speech(all_pcm, threshold=55.0):
                                        cooldown_until = time.time() + 0.8
                                        continue

                                    best, ru_t, en_t, g_ok = recognize_dual(
                                        all_pcm, sr_recognizer, fallback_vosk=fallback_recognizer, timeout_sec=4.0
                                    )
                                    verified = has_wake_call(best) or has_wake_call(ru_t) or has_wake_call(en_t)
                                    if not verified and not g_ok and vosk_wake_conf >= 0.88:
                                        verified = True

                                    if not verified:
                                        cooldown_until = time.time() + 0.8
                                        continue

                                    chosen = best or ru_t or en_t
                                    cleaned = clean_wake_prefix(chosen)
                                    if not cleaned:
                                        cleaned = "Hey Capri!"
                                    emit({"event": "pc_command", "text": cleaned, "raw": chosen})
                                    cooldown_until = time.time() + 3.0
                finally:
                    try:
                        stream.stop_stream()
                        stream.close()
                    except Exception:
                        pass
        except Exception as e:
            emit({"event": "error", "message": f"Loopback stream error: {e}"})
            time.sleep(2.0)


if __name__ == "__main__":
    if "--once" in sys.argv:
        run_once()
    else:
        run_daemon()
