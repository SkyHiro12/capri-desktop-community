# -*- coding: utf-8 -*-
import sys

def main():
    if len(sys.argv) < 2:
        return
    cmd = sys.argv[1].lower()
    
    try:
        from pycaw.pycaw import AudioUtilities
        speakers = AudioUtilities.GetSpeakers()
        ep = speakers.EndpointVolume
        
        if cmd == 'set':
            val = float(sys.argv[2])
            val = max(0.0, min(100.0, val))
            ep.SetMute(0, None)
            speakers.volume_percent = val
            print(f"OK:{round(speakers.volume_percent)}")
        elif cmd == 'up':
            delta = float(sys.argv[2]) if len(sys.argv) > 2 else 10.0
            cur = speakers.volume_percent
            new_val = min(100.0, cur + delta)
            ep.SetMute(0, None)
            speakers.volume_percent = new_val
            print(f"OK:{round(speakers.volume_percent)}")
        elif cmd == 'down':
            delta = float(sys.argv[2]) if len(sys.argv) > 2 else 10.0
            cur = speakers.volume_percent
            new_val = max(0.0, cur - delta)
            speakers.volume_percent = new_val
            print(f"OK:{round(speakers.volume_percent)}")
        elif cmd == 'mute':
            is_muted = ep.GetMute()
            ep.SetMute(0 if is_muted else 1, None)
            print(f"MUTE:{not is_muted}")
        elif cmd == 'unmute':
            ep.SetMute(0, None)
            print("MUTE:False")
        elif cmd == 'get':
            print(f"VOL:{round(speakers.volume_percent)},MUTE:{ep.GetMute()}")
    except Exception as e:
        print(f"ERR:{e}", file=sys.stderr)
        sys.exit(1)

if __name__ == '__main__':
    main()

