#!/usr/bin/env python3
"""
Warm persistent mlx-whisper worker for Apple Silicon (M1-M5) Macs.
Reads 16kHz mono PCM .wav via Python stdlib `wave` -> numpy float32 array directly,
so ZERO ffmpeg dependency is needed!
Reads newline-delimited JSON requests on stdin:
  {"id":"1","audio_path":"/tmp/.../slice.wav","prompt":"..."}
Emits JSON responses on stdout:
  {"id":"1","ok":true,"text":"..."}
"""
import json
import os
import sys
import wave

MODEL_REPO = os.environ.get("MLX_WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")

# Common Whisper hallucination artifacts on near-silence
HALLUCINATION_FILTERS = {
    "谢谢观看", "感谢观看", "请不吝点赞", "订阅", "字幕由", "字幕提供",
    "Thank you.", "Thanks for watching.", "you", "You", "...", "。", "，"
}


def load_wav_as_float32(wav_path: str):
    import numpy as np
    with wave.open(wav_path, "rb") as wf:
        frames = wf.readframes(wf.getnframes())
        samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    return samples


def main():
    try:
        import mlx_whisper
        import numpy  # noqa: F401
    except Exception as exc:
        print(json.dumps({"type": "fatal", "error": f"未安装 mlx-whisper: {exc}"}, ensure_ascii=False), flush=True)
        sys.exit(1)

    print(json.dumps({"type": "ready", "model": MODEL_REPO}, ensure_ascii=False), flush=True)

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue

        req_id = req.get("id", "")
        audio_path = req.get("audio_path", "")
        prompt = req.get("prompt", "")
        try:
            audio_input = load_wav_as_float32(audio_path) if audio_path.lower().endswith(".wav") else audio_path
            kwargs = {
                "path_or_hf_repo": MODEL_REPO,
                "language": "zh",
                "condition_on_previous_text": False,
            }
            if prompt:
                kwargs["initial_prompt"] = prompt[-180:]
            result = mlx_whisper.transcribe(audio_input, **kwargs)
            text = (result.get("text") or "").strip()
            if text in HALLUCINATION_FILTERS:
                text = ""
            print(json.dumps({"id": req_id, "ok": True, "text": text}, ensure_ascii=False), flush=True)
        except Exception as exc:
            print(json.dumps({"id": req_id, "ok": False, "error": str(exc)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
