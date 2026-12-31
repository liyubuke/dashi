#!/usr/bin/env python3
"""
Warm persistent mlx-whisper worker for Apple Silicon (M1-M5) Macs.
Reads newline-delimited JSON requests on stdin:
  {"id":"1","audio_path":"/tmp/.../slice.webm","prompt":"..."}
Emits JSON responses on stdout:
  {"id":"1","ok":true,"text":"..."}
Keeps Whisper weights warm in unified memory for ~0.2s latency per slice.
"""
import json
import os
import sys

MODEL_REPO = os.environ.get("MLX_WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")

def main():
    try:
        import mlx_whisper
    except Exception as exc:
        print(json.dumps({"type": "fatal", "error": f"mlx_whisper import failed: {exc}"}, ensure_ascii=False), flush=True)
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
            kwargs = {
                "path_or_hf_repo": MODEL_REPO,
                "language": "zh",
                "condition_on_previous_text": False,
            }
            if prompt:
                kwargs["initial_prompt"] = prompt[-200:]
            result = mlx_whisper.transcribe(audio_path, **kwargs)
            text = (result.get("text") or "").strip()
            print(json.dumps({"id": req_id, "ok": True, "text": text}, ensure_ascii=False), flush=True)
        except Exception as exc:
            print(json.dumps({"id": req_id, "ok": False, "error": str(exc)}, ensure_ascii=False), flush=True)

if __name__ == "__main__":
    main()
