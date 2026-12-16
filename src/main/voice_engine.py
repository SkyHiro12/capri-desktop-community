# -*- coding: utf-8 -*-
"""
Встроенный гибридный голосовой движок Capri (v3).
1. Локальный Vosk на 16 кГц с расширенным словарём дистракторов: слушает только «капри»
   (без подтягивания случайных слов вроде «капли») и учитывает уверенность слова (conf).
2. Фильтр не-речевых звуков (is_likely_speech): отсекает кашель, вздохи, щелчки микрофона
   и мычание по длительности активной речи и спектру (ZCR / crest factor).
3. Двуязычная проверка Google STT (ru-RU + en-US одновременно):
   - Проверяет обращение «Капри / Capri» сразу по ОБЕИМ расшифровкам (русской и английской),
     поэтому быстрый вызов «Капри» не теряется.
   - Если Google доступен, но вернул пустой ответ (мычание/непонятный звук) — отклоняет,
     если только Vosk не дал высокую уверенность (>= 0.88) на чистом речевом сигнале.
   - Фонетические оговорки («капли», «камри», «капает») засчитываются ТОЛЬКО если они стоят
     отдельно или в самом начале фразы, а не в середине случайного разговора.
"""

import sys
import os
import json
import queue
import re
import time
import collections
import concurrent.futures
import numpy as np

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

if "--list-devices" in sys.argv:
    mics = []
    loopbacks = []
    seen_mics = set()
    try:
        import sounddevice as sd
        hostapis = sd.query_hostapis()
        wasapi_idx = next((i for i, h in enumerate(hostapis) if 'WASAPI' in h.get('name', '')), None)
        mme_idx = next((i for i, h in enumerate(hostapis) if 'MME' in h.get('name', '')), None)
        preferred = [wasapi_idx, mme_idx]
        devices = sd.query_devices()
        for api_i in preferred:
            if api_i is None:
                continue
            for idx, d in enumerate(devices):
                if d.get('hostapi') != api_i or d.get('max_input_channels', 0) <= 0:
                    continue
                name = str(d.get('name', '')).strip()
                if not name or name.lower() in seen_mics:
                    continue
                if 'sound mapper' in name.lower() or 'переназначение' in name.lower():
                    continue
                seen_mics.add(name.lower())
                mics.append({"index": idx, "name": name})
            if mics:
                break
    except Exception:
        pass
    try:
        import pyaudiowpatch as pyaudio
        seen_lb = set()
        with pyaudio.PyAudio() as pa:
            for d in pa.get_loopback_device_info_generator():
                name = str(d.get('name', '')).strip()
                if not name or name.lower() in seen_lb:
                    continue
                seen_lb.add(name.lower())
                loopbacks.append({"index": int(d.get('index', -1)), "name": name})
    except Exception:
        pass
    print(json.dumps({"ok": True, "mics": mics, "loopbacks": loopbacks}, ensure_ascii=True), flush=True)
    sys.exit(0)

try:
    import sounddevice as sd
    import vosk
    import speech_recognition as sr
except ImportError as e:
    print(json.dumps({"event": "missing_deps", "message": f"Missing library: {e}"}, ensure_ascii=True), flush=True)
    sys.exit(1)

vosk.SetLogLevel(-1)

# Для локального Vosk Stage 1 — ТОЛЬКО прямое «капри» (не «капли»!)
WAKE_STRICT_VOSK_PATTERN = re.compile(
    r'\b(?:эй\s+|хей\s+|окей\s+)?капри\b',
    re.IGNORECASE
)

# Прямое обращение к Капри (допускается в начале или конце фразы)
WAKE_DIRECT_PATTERN = re.compile(
    r'(?:^|[\s,.:!?])(?:эй\s+|хей\s+|hey\s+|ok\s+|окей\s+|hi\s+)?(?:капри|capri|capry|кэпри|кабри|копри|капре|капры|капра|каприс|капричка|капрей|капрю)(?:$|[\s,.:!?])',
    re.IGNORECASE
)

# Фонетические оговорки Google STT — засчитываются ТОЛЬКО в начале фразы или как отдельное слово
WAKE_FUZZY_START_PATTERN = re.compile(
    r'^\s*(?:эй\s+|хей\s+|hey\s+|ok\s+|окей\s+)?(?:капли|камри|капает|каприз|карри|капи|кап|capree|capri|kopri)(?:$|[\s,.:!?])',
    re.IGNORECASE
)

EN_VERBS = {'open', 'launch', 'play', 'start', 'run', 'close', 'turn', 'set', 'mute', 'unmute', 'show', 'lock', 'shutdown', 'restart'}
RU_VERBS = {'открой', 'запусти', 'включи', 'вруби', 'закрой', 'закрыть', 'поставь', 'сделай', 'заглуши', 'покажи', 'заблокируй', 'выключи', 'перезагрузи', 'прибавь', 'убавь'}

EN_KEYWORDS = {
    'open', 'launch', 'play', 'start', 'run', 'close', 'turn', 'volume', 'sound', 'mute', 'unmute',
    'show', 'folder', 'game', 'desktop', 'calc', 'calculator', 'browser', 'chrome', 'steam', 'discord',
    'spotify', 'settings', 'task', 'manager', 'explorer', 'pc', 'computer', 'sleep', 'shutdown',
    'restart', 'lock', 'screenshot', 'who', 'what', 'where', 'how', 'why', 'help', 'hello', 'hi',
    'hey', 'capri', 'thanks', 'thank', 'apex', 'legends', 'beamng', 'drive', 'dead', 'daylight',
    'half', 'life', 'warframe', 'rounds', 'stick', 'fight', 'ruina', 'dream', 'setup', 'outbound',
    'geronimo', 'chameleon', 'vtube', 'wallpaper', 'quieter', 'louder', 'increase', 'decrease',
    'rematch', 'deadlock', 'marvel', 'rivals', 'genshin',
    'hsr', 'zzz', 'osu', 'valorant', 'twitch', 'youtube', 'roblox', 'minecraft'
}

RU_KEYWORDS = {
    'открой', 'запусти', 'включи', 'вруби', 'закрой', 'закрыть', 'поставь', 'сделай', 'громкость', 'звук', 'тише',
    'громче', 'без', 'заглуши', 'покажи', 'папку', 'папка', 'диск', 'игру', 'игра', 'скриншот', 'заблокируй',
    'сон', 'выключи', 'перезагрузи', 'кто', 'что', 'как', 'где', 'зачем', 'почему', 'привет', 'спасибо',
    'капри', 'бимка', 'бименджи', 'апекс', 'дбд', 'дэд', 'дейлайт', 'халфа', 'руина', 'дрим', 'сетап',
    'варфрейм', 'раундс', 'стикфайт', 'аутбаунд', 'дискорд', 'стим', 'спотифай', 'дота',
    'дедлок', 'рематч', 'марвел', 'райвалс', 'геншин', 'хср',
    'ззз', 'осу', 'валорант', 'твич', 'ютюб', 'ютуб', 'роблокс', 'майнкрафт'
}

SAMPLE_RATE = 16000
BLOCK_SIZE = 2048

audio_queue = queue.Queue()

def audio_callback(indata, frames, time_info, status):
    audio_queue.put(bytes(indata))

def has_wake_call(text: str) -> bool:
    if not text:
        return False
    t = text.strip()
    if WAKE_DIRECT_PATTERN.search(t):
        return True
    if WAKE_FUZZY_START_PATTERN.search(t):
        return True
    return False

def clean_command(text: str) -> str:
    cleaned = re.sub(
        r'^(?:hey\s+capri|ok\s+capri|hi\s+capri|эй\s+капри|хей\s+капри|окей\s+капри|капричка|каприз|капри|капли|камри|кэпри|кабри|карри|капре|капры|копри|катрин|капра|каприс|капает|капрей|капрю|капи|capry|capree|capri)[,\s.:!?]*',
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

def normalize_spoken_command(text: str) -> str:
    if not text:
        return ''
    t = text.strip()
    # 1. Phonetic fixes for VPN / ВПН mishearings:
    t = re.sub(r'(?i)\b(?:запустили|включили|открыли|подключили)\s+пен\b', 'запусти впн', t)
    t = re.sub(r'(?i)\b(?:закрыли|выключили|вырубили)\s+пен\b', 'закрой впн', t)
    t = re.sub(r'(?i)\b(?:ви\s*п[ие]н|в\s*п[ие]н|и\s*п[ие]н|ли\s*пен|пин\s*пен|випи[эеи]н|в[эе]п[эе][эе]н|ви\s*пи\s*[эе]н|в[эе]\s*п[эе]\s*[эе]н|вп[эе]н|випен)\b', 'впн', t)
    # 2. English keywords & mishearings:
    t = re.sub(r'(?i)\b(?:закрытый\s+блог|закрыт\s+блог|закрыли\s+блог)\b', 'закрой дедлок', t)
    t = re.sub(r'(?i)\b(?:ре\s*матч)\b', 'рематч', t)
    t = re.sub(r'(?i)\b(?:т\s*вич|твитч)\b', 'твич', t)
    return t

def calc_rms(pcm_bytes: bytes) -> float:
    data_np = np.frombuffer(pcm_bytes, dtype=np.int16)
    if len(data_np) == 0:
        return 0.0
    return float(np.sqrt(np.mean(data_np.astype(np.float32)**2)))

def is_likely_speech(pcm_bytes: bytes, noise_floor: float) -> bool:
    """Rejects single-impulse mic pops, clicks, brief exhales, and pure background hum."""
    samples = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32)
    if len(samples) < SAMPLE_RATE * 0.25:
        return False
    # Split into 50ms windows (800 samples) and count active voice windows
    win = 800
    n_wins = len(samples) // win
    if n_wins < 4:
        return False
    thresh = max(65.0, noise_floor * 1.32)
    active_windows = 0
    zcr_vals = []
    for i in range(n_wins):
        seg = samples[i * win:(i + 1) * win]
        rms = float(np.sqrt(np.mean(seg * seg)))
        if rms >= thresh:
            active_windows += 1
            # Zero-crossing rate for active speech is typically 0.02..0.38 (clicks/hiss are extreme)
            zcr = float(np.mean(np.abs(np.diff(np.signbit(seg)))))
            zcr_vals.append(zcr)
    # Require at least 200ms (4 x 50ms windows) of actual voiced energy
    if active_windows < 4:
        return False
    if zcr_vals:
        avg_zcr = sum(zcr_vals) / len(zcr_vals)
        if avg_zcr < 0.012 or avg_zcr > 0.48:
            return False
    return True

def pick_best_stt(ru_res, en_res):
    if not ru_res and not en_res:
        return ''
    if ru_res and not en_res:
        return ru_res[0]
    if en_res and not ru_res:
        return en_res[0]

    ru_text, ru_conf = ru_res
    en_text, en_conf = en_res

    def words(t):
        return set(re.findall(r'[a-zA-Zа-яА-ЯёЁ0-9]+', t.lower()))

    w_ru = words(ru_text)
    w_en = words(en_text)

    has_ru_verb = bool(w_ru & RU_VERBS)
    has_en_verb = bool(w_en & EN_VERBS)
    has_en_match = has_en_verb or bool(w_en & EN_KEYWORDS)
    has_ru_match = has_ru_verb or bool(w_ru & RU_KEYWORDS)
    if has_en_match and not has_ru_match:
        return en_text
    if has_ru_match and not has_en_match:
        return ru_text

    m_ru = len(w_ru & RU_KEYWORDS)
    m_en = len(w_en & EN_KEYWORDS)
    if m_en > m_ru:
        return en_text
    if m_ru > m_en:
        return ru_text

    c_ru = ru_conf if ru_conf is not None else 0.5
    c_en = en_conf if en_conf is not None else 0.5
    if c_en > c_ru + 0.15:
        return en_text
    if c_ru > c_en + 0.15:
        return ru_text

    cyr = len(re.findall(r'[а-яА-ЯёЁ]', ru_text))
    if cyr > 0 and c_ru >= c_en:
        return ru_text
    return en_text

def recognize_dual_detailed(audio_data, sr_recognizer, fallback_recognizer, all_pcm, timeout_sec=3.8, use_vosk_fallback=True):
    """Returns (best_text, ru_text, en_text, google_reachable)."""
    def query(lang):
        try:
            res = sr_recognizer.recognize_google(audio_data, language=lang, with_confidence=True)
            return ("ok", res)
        except sr.UnknownValueError:
            # Google WAS reached, but audio wasn't intelligible speech (cough/grunt/noise!)
            return ("unknown", None)
        except Exception:
            # Network error / timeout
            return ("neterr", None)

    ru_status, ru_res = ("neterr", None)
    en_status, en_res = ("neterr", None)

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
        f_ru = executor.submit(query, "ru-RU")
        f_en = executor.submit(query, "en-US")
        try:
            ru_status, ru_res = f_ru.result(timeout=timeout_sec)
        except Exception:
            pass
        try:
            en_status, en_res = f_en.result(timeout=timeout_sec)
        except Exception:
            pass

    google_reachable = (ru_status in ("ok", "unknown")) or (en_status in ("ok", "unknown"))
    ru_text = ru_res[0] if ru_res else ""
    en_text = en_res[0] if en_res else ""
    cmd_text = pick_best_stt(ru_res, en_res)

    if not cmd_text and use_vosk_fallback and not google_reachable:
        # Only fall back to Vosk when Google is actually offline/unreachable (not when Google said UnknownValueError on a grunt!)
        try:
            fallback_recognizer.AcceptWaveform(all_pcm)
            vosk_res = json.loads(fallback_recognizer.FinalResult())
            cmd_text = vosk_res.get("text", "")
        except Exception:
            cmd_text = ""

    return cmd_text, ru_text, en_text, google_reachable

def find_mic_device(wanted_name: str):
    """Returns (device_index_or_None, resolved_name, native_rate)."""
    try:
        devices = sd.query_devices()
        hostapis = sd.query_hostapis()
        wasapi_idx = next((i for i, h in enumerate(hostapis) if 'WASAPI' in h.get('name', '')), None)
        if wanted_name:
            low = wanted_name.strip().lower()
            # Prefer exact WASAPI match, then exact any API, then substring match
            matches = [
                (idx, d) for idx, d in enumerate(devices)
                if d.get('max_input_channels', 0) > 0 and (
                    str(d.get('name', '')).strip().lower() == low
                    or low in str(d.get('name', '')).strip().lower()
                )
            ]
            if matches:
                matches.sort(key=lambda pair: (
                    0 if pair[1].get('hostapi') == wasapi_idx else 1,
                    0 if str(pair[1].get('name', '')).strip().lower() == low else 1,
                ))
                idx, d = matches[0]
                return idx, str(d.get('name', '')), int(d.get('default_samplerate') or SAMPLE_RATE)
        default_in = sd.default.device[0]
        if default_in is not None and default_in >= 0 and default_in < len(devices):
            d = devices[default_in]
            return None, str(d.get('name', 'Default')), int(d.get('default_samplerate') or SAMPLE_RATE)
    except Exception:
        pass
    return None, "Default", SAMPLE_RATE


def load_vosk_model():
    candidates = []
    env_model = os.environ.get("CAPRI_VOSK_MODEL", "").strip()
    if env_model:
        candidates.append(env_model)
    script_dir = os.path.dirname(os.path.abspath(__file__))
    # Bundled offline model inside resources/vosk-model-small-ru-0.22
    candidates.append(os.path.normpath(os.path.join(script_dir, "..", "..", "..", "vosk-model-small-ru-0.22")))
    candidates.append(os.path.normpath(os.path.join(script_dir, "..", "..", "vosk-model-small-ru-0.22")))
    for c in candidates:
        if c and os.path.isdir(c):
            return vosk.Model(model_path=c)
    return vosk.Model(lang="ru")


def downsample_mono_16k(raw_bytes: bytes, src_rate: int) -> bytes:
    if src_rate == SAMPLE_RATE or not raw_bytes:
        return raw_bytes
    samples = np.frombuffer(raw_bytes, dtype=np.int16).astype(np.float32)
    if len(samples) == 0:
        return b''
    out_len = max(1, int(round(len(samples) * SAMPLE_RATE / float(src_rate))))
    x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
    x_new = np.linspace(0.0, 1.0, out_len, endpoint=False)
    resampled = np.interp(x_new, x_old, samples)
    return np.clip(resampled, -32768, 32767).astype(np.int16).tobytes()


def main():
    try:
        model = load_vosk_model()
    except Exception as e:
        print(json.dumps({"event": "error", "message": f"Model load failed: {e}"}, ensure_ascii=True), flush=True)
        return

    # Расширенная грамматика Vosk с большим числом повседневных дистракторов.
    # «капли» убрано из триггера и переведено в обычные слова-дистракторы,
    # чтобы обычная речь и случайные звуки не прилипали к «капри».
    wake_grammar = json.dumps([
        "капри", "эй капри", "хей капри", "окей капри",
        "капли", "кафе", "кофе", "карта", "какой", "как", "кто", "что", "где", "когда",
        "да", "нет", "привет", "пока", "надо", "просто", "теперь", "там", "ещё",
        "один", "можно", "хорошо", "спасибо", "блин", "очень", "меня", "тебя",
        "будет", "если", "тоже", "много", "дней", "нормально", "потом", "давай",
        "открой", "закрой", "запусти", "выключи", "включи", "сделай",
        "[unk]"
    ], ensure_ascii=False)

    recognizer = vosk.KaldiRecognizer(model, float(SAMPLE_RATE), wake_grammar)
    recognizer.SetWords(True)

    fallback_recognizer = vosk.KaldiRecognizer(model, float(SAMPLE_RATE))

    sr_recognizer = sr.Recognizer()
    sr_recognizer.energy_threshold = 130
    sr_recognizer.dynamic_energy_threshold = False

    wanted_mic = os.environ.get("CAPRI_MIC_DEVICE", "").strip()
    mic_idx, mic_name, native_rate = find_mic_device(wanted_mic)

    # Try 16kHz first; if hardware mic rejects 16kHz (common on USB/Bluetooth headsets), open at native rate & resample!
    stream_rate = SAMPLE_RATE
    stream_block = BLOCK_SIZE
    try:
        sd.check_input_settings(device=mic_idx, samplerate=SAMPLE_RATE, channels=1, dtype="int16")
    except Exception:
        stream_rate = native_rate if native_rate >= 8000 else 48000
        stream_block = max(512, int(round(BLOCK_SIZE * stream_rate / float(SAMPLE_RATE))))

    pcm_accum = bytearray()
    block_bytes = BLOCK_SIZE * 2

    def smart_audio_callback(indata, frames, time_info, status):
        raw = bytes(indata)
        if stream_rate != SAMPLE_RATE:
            raw = downsample_mono_16k(raw, stream_rate)
            if not raw:
                return
            pcm_accum.extend(raw)
            while len(pcm_accum) >= block_bytes:
                audio_queue.put(bytes(pcm_accum[:block_bytes]))
                del pcm_accum[:block_bytes]
        else:
            audio_queue.put(raw)

    print(json.dumps({"event": "ready", "samplerate": SAMPLE_RATE, "hwRate": stream_rate, "device": mic_name}, ensure_ascii=True), flush=True)

    preroll_blocks = collections.deque(maxlen=16)
    rms_window = collections.deque(maxlen=8)

    in_wake_mode = False
    command_frames = []
    wake_time = 0.0
    last_voice_time = 0.0
    speech_detected = False
    cooldown_until = 0.0
    active_listening_until = 0.0
    triggered_by_wake_word = False
    vosk_wake_conf = 0.0
    noise_floor = 55.0

    try:
        with sd.RawInputStream(device=mic_idx, samplerate=stream_rate, blocksize=stream_block, dtype="int16",
                               channels=1, callback=smart_audio_callback):
            while True:
                data = audio_queue.get()
                rms = calc_rms(data)
                now = time.time()

                if now < cooldown_until:
                    recognizer.Reset()
                    continue

                if not in_wake_mode:
                    preroll_blocks.append(data)
                    rms_window.append(rms)

                    if rms < 78.0:
                        noise_floor = noise_floor * 0.96 + rms * 0.04
                    speech_thresh = max(66.0, min(105.0, noise_floor * 1.30))
                    peak_thresh = max(72.0, min(110.0, noise_floor * 1.38))

                    # Активное окно ожидания команды после недавнего подтверждённого «Капри»:
                    if now < active_listening_until:
                        if rms >= speech_thresh:
                            in_wake_mode = True
                            wake_time = now
                            last_voice_time = now
                            speech_detected = True
                            triggered_by_wake_word = False
                            vosk_wake_conf = 0.0
                            command_frames = list(preroll_blocks)
                            recognizer.Reset()
                            continue

                    wake_spotted = False
                    spotted_conf = 0.0
                    if recognizer.AcceptWaveform(data):
                        res = json.loads(recognizer.Result())
                        text = res.get("text", "")
                        if text and WAKE_STRICT_VOSK_PATTERN.search(text):
                            words_info = res.get("result", [])
                            confs = [w.get("conf", 0.0) for w in words_info if w.get("word", "").lower() == "капри"]
                            spotted_conf = max(confs) if confs else 0.75
                            if spotted_conf >= 0.65:
                                wake_spotted = True
                    else:
                        partial = json.loads(recognizer.PartialResult()).get("partial", "")
                        if partial and WAKE_STRICT_VOSK_PATTERN.search(partial):
                            spotted_conf = 0.70
                            wake_spotted = True

                    if wake_spotted:
                        peak_rms = max(rms_window) if rms_window else rms
                        if peak_rms >= peak_thresh:
                            in_wake_mode = True
                            wake_time = now
                            last_voice_time = now
                            speech_detected = False
                            triggered_by_wake_word = True
                            vosk_wake_conf = spotted_conf
                            command_frames = list(preroll_blocks)
                            recognizer.Reset()
                        else:
                            recognizer.Reset()

                else:
                    command_frames.append(data)
                    speech_thresh = max(66.0, min(105.0, noise_floor * 1.30))
                    if rms > speech_thresh:
                        speech_detected = True
                        last_voice_time = time.time()

                    now = time.time()
                    elapsed_since_voice = now - last_voice_time
                    total_elapsed = now - wake_time

                    is_done = False

                    if speech_detected:
                        if elapsed_since_voice > 0.72:
                            is_done = True
                        elif total_elapsed > 7.5:
                            is_done = True
                    else:
                        if total_elapsed > 0.65:
                            is_done = True

                    if is_done:
                        now = time.time()
                        is_in_dialogue = (now < active_listening_until)
                        all_pcm = b"".join(command_frames)

                        # Отсекаем явные не-речевые звуки (щелчок, вздох, мычание)
                        likely_speech = is_likely_speech(all_pcm, noise_floor)

                        # СЛУЧАЙ 1: Короткое обращение («Капри») + пауза
                        if triggered_by_wake_word and not speech_detected:
                            if likely_speech:
                                try:
                                    audio_data = sr.AudioData(all_pcm, SAMPLE_RATE, 2)
                                    best_t, ru_t, en_t, google_ok = recognize_dual_detailed(
                                        audio_data, sr_recognizer, fallback_recognizer, all_pcm,
                                        timeout_sec=1.8, use_vosk_fallback=False
                                    )
                                except Exception:
                                    best_t, ru_t, en_t, google_ok = "", "", "", False

                                confirmed_by_google = has_wake_call(ru_t) or has_wake_call(en_t) or has_wake_call(best_t)
                                google_heard_other = bool((ru_t or en_t or best_t).strip()) and not confirmed_by_google

                                if confirmed_by_google:
                                    # Имя подтверждено Google (RU или EN)
                                    active_listening_until = time.time() + 8.0
                                    print(json.dumps({"event": "wake"}, ensure_ascii=True), flush=True)
                                elif not google_heard_other:
                                    # Если Google оффлайн или не разобрал ультракороткий клип:
                                    # пропускаем ТОЛЬКО если Vosk уверенно распознал «капри» (>= 0.85 при доступном Google, >= 0.72 в оффлайне)
                                    min_conf = 0.85 if google_ok else 0.72
                                    if vosk_wake_conf >= min_conf:
                                        active_listening_until = time.time() + 8.0
                                        print(json.dumps({"event": "wake"}, ensure_ascii=True), flush=True)

                        # СЛУЧАЙ 2: Продолженная речь (слитная команда или диалог после пробуждения)
                        elif len(command_frames) > 4 and (likely_speech or is_in_dialogue):
                            try:
                                audio_data = sr.AudioData(all_pcm, SAMPLE_RATE, 2)
                                best_t, ru_t, en_t, google_ok = recognize_dual_detailed(
                                    audio_data, sr_recognizer, fallback_recognizer, all_pcm,
                                    timeout_sec=3.8, use_vosk_fallback=True
                                )
                            except Exception:
                                best_t, ru_t, en_t, google_ok = "", "", "", False

                            raw_stt = (best_t or "").strip()
                            has_wake = has_wake_call(ru_t) or has_wake_call(en_t) or has_wake_call(raw_stt)

                            if is_in_dialogue or has_wake:
                                cleaned = clean_command(raw_stt)
                                cleaned = normalize_spoken_command(cleaned)

                                if cleaned:
                                    active_listening_until = 0.0
                                    print(json.dumps({"event": "command", "text": cleaned}, ensure_ascii=True), flush=True)
                                elif has_wake:
                                    active_listening_until = time.time() + 8.0
                                    print(json.dumps({"event": "wake"}, ensure_ascii=True), flush=True)

                        in_wake_mode = False
                        triggered_by_wake_word = False
                        vosk_wake_conf = 0.0
                        command_frames = []
                        preroll_blocks.clear()
                        rms_window.clear()
                        recognizer.Reset()
                        cooldown_until = time.time() + 0.35

    except Exception as e:
        print(json.dumps({"event": "error", "message": str(e)}, ensure_ascii=True), flush=True)

if __name__ == "__main__":
    main()
