#!/usr/bin/env python3
"""
Warm persistent mlx-whisper + CAM++ speaker voiceprint worker for Apple Silicon (M1-M5) Macs.
Reads 16kHz mono PCM .wav via Python stdlib `wave` -> numpy float32 array directly,
so ZERO ffmpeg dependency is needed!
Reads newline-delimited JSON requests on stdin:
  {"id":"1","audio_path":"/tmp/.../slice.wav","prompt":"...","extract_voiceprint":true}
Emits JSON responses on stdout:
  {"id":"1","ok":true,"text":"...","embedding":[...],"audio_sec":2.4}
"""
import json
import os
import re
import sys
import wave
from collections import Counter

MODEL_REPO = os.environ.get("MLX_WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")
SPEAKER_MODEL_PATH = os.environ.get(
    "MEETING_COPILOT_SPEAKER_MODEL",
    os.path.expanduser("~/.cache/meeting-copilot/models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"),
)

# Common Whisper hallucination artifacts on near-silence
HALLUCINATION_EXACT = {
    "谢谢观看", "感谢观看", "请不吝点赞", "订阅", "字幕由", "字幕提供",
    "Thank you.", "Thanks for watching.", "you", "You", "...", "。", "，",
}
HALLUCINATION_SUBSTRINGS = (
    "优优独播剧场",
    "YoYo Television",
    "Amara.org",
    "请不吝点赞 订阅 转发",
    "打赏支持明镜",
    "字幕由索兰娅",
)

# Matches 1-4 character units repeated 4+ times in a row (e.g. "稍稍稍稍稍..." or "的是的是的是的是")
REPEAT_LOOP_RE = re.compile(r"(.{1,4}?)\1{3,}")
TIMESTAMP_SPEAKER_RE = re.compile(r"\[\d{2}:\d{2}:\d{2}\]\s*(?:[^\n：:]{1,16}[：:])?\s*")


def load_wav_as_float32(wav_path: str):
    import numpy as np
    with wave.open(wav_path, "rb") as wf:
        sr = wf.getframerate()
        frames = wf.readframes(wf.getnframes())
        samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    return samples, sr


def trim_active_speech(samples, sample_rate: int = 16000):
    """Trim leading/trailing silence so both Whisper and voiceprint focus on active speech."""
    import numpy as np
    if samples.size == 0:
        return samples, 0.0, 0.0
    frame_len = max(1, int(sample_rate * 0.02))  # 20ms frames
    num_frames = samples.size // frame_len
    if num_frames <= 0:
        peak = float(np.max(np.abs(samples))) if samples.size else 0.0
        return samples, float(samples.size) / float(sample_rate), peak
    trimmed_len = num_frames * frame_len
    frames = samples[:trimmed_len].reshape(num_frames, frame_len)
    rms = np.sqrt(np.mean(frames * frames, axis=1))
    peak = float(np.max(rms)) if rms.size else 0.0
    thresh = max(0.008, peak * 0.12)
    active = np.where(rms >= thresh)[0]
    if active.size == 0:
        return samples, 0.0, peak
    # Keep ~160ms padding around speech for natural ASR onset/offset
    start = max(0, int(active[0]) - 8) * frame_len
    end = min(num_frames, int(active[-1]) + 9) * frame_len
    active_audio = samples[start:end]
    active_sec = float(active.size * frame_len) / float(sample_rate)
    return active_audio, round(active_sec, 3), peak


def sanitize_prompt(prompt: str) -> str:
    """Prevent poisoned / repetitive history from feeding back into Whisper initial_prompt."""
    if not prompt:
        return ""
    cleaned = prompt.replace("\ufffd", "")
    cleaned = TIMESTAMP_SPEAKER_RE.sub("", cleaned)
    cleaned = REPEAT_LOOP_RE.sub("", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) >= 12:
        top_cnt = Counter(c for c in cleaned if not c.isspace()).most_common(1)
        if top_cnt and top_cnt[0][1] / max(1, len(cleaned)) > 0.45:
            return ""
    return cleaned[-120:]


def clean_transcript(text: str) -> str:
    """Strip replacement chars, collapse/cut repetition loops, and filter known Whisper hallucinations."""
    if not text:
        return ""
    t = text.replace("\ufffd", "").strip()
    if not t:
        return ""

    for sub in HALLUCINATION_SUBSTRINGS:
        if sub in t:
            return ""

    # If a repetition loop starts mid-sentence (e.g. "xxx 稍稍稍稍稍..."), truncate from the loop onward
    m = REPEAT_LOOP_RE.search(t)
    if m:
        prefix = t[: m.start()].strip()
        tail = t[m.end() :].strip()
        # Keep non-repetitive prefix only if it is meaningful; drop repetitive tail/loop
        if len(prefix) >= 3 and not REPEAT_LOOP_RE.search(prefix):
            t = prefix
        elif len(tail) >= 4 and not REPEAT_LOOP_RE.search(tail):
            t = tail
        else:
            return ""

    # Check single-character dominance (catches broken loops like "稍稍稍稍稍")
    non_space = [c for c in t if not c.isspace()]
    if len(non_space) >= 10:
        top_char, top_cnt = Counter(non_space).most_common(1)[0]
        if top_cnt / len(non_space) >= 0.5:
            return ""

    t = t.strip(" \t\r\n")
    if t in HALLUCINATION_EXACT:
        return ""
    return t


def extract_clean_text_from_result(result: dict) -> str:
    segments = result.get("segments")
    if isinstance(segments, list) and segments:
        kept = []
        for seg in segments:
            seg_text = (seg.get("text") or "").strip()
            if not seg_text:
                continue
            no_speech = float(seg.get("no_speech_prob") or 0.0)
            comp_ratio = float(seg.get("compression_ratio") or 1.0)
            avg_logprob = float(seg.get("avg_logprob") or 0.0)
            if no_speech > 0.65 or comp_ratio > 2.0 or avg_logprob < -1.1:
                continue
            cleaned_seg = clean_transcript(seg_text)
            if cleaned_seg:
                kept.append(cleaned_seg)
        return clean_transcript(" ".join(kept))
    return clean_transcript(result.get("text") or "")


def init_speaker_extractor():
    if not SPEAKER_MODEL_PATH or not os.path.isfile(SPEAKER_MODEL_PATH):
        return None
    try:
        import sherpa_onnx
        cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=SPEAKER_MODEL_PATH,
            num_threads=2,
            debug=False,
            provider="cpu",
        )
        return sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
    except Exception:
        return None


def extract_voiceprint(extractor, active_audio, active_sec: float, sample_rate: int = 16000):
    import numpy as np
    if extractor is None or active_audio is None:
        return None, active_sec
    if active_sec < 0.55 or active_audio.size < int(sample_rate * 0.55):
        return None, active_sec
    stream = extractor.create_stream()
    stream.accept_waveform(sample_rate=sample_rate, waveform=active_audio.astype(np.float32))
    stream.input_finished()
    emb = np.array(extractor.compute(stream), dtype=np.float32)
    norm = float(np.linalg.norm(emb))
    if not np.isfinite(norm) or norm < 1e-8:
        return None, active_sec
    emb = emb / norm
    return [round(float(x), 6) for x in emb.tolist()], active_sec


def main():
    try:
        import mlx_whisper
        import numpy  # noqa: F401
    except Exception as exc:
        print(json.dumps({"type": "fatal", "error": f"未安装 mlx-whisper: {exc}"}, ensure_ascii=False), flush=True)
        sys.exit(1)

    speaker_extractor = init_speaker_extractor()
    print(
        json.dumps(
            {
                "type": "ready",
                "model": MODEL_REPO,
                "voiceprint": bool(speaker_extractor is not None),
            },
            ensure_ascii=False,
        ),
        flush=True,
    )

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
        want_vp = bool(req.get("extract_voiceprint", True))
        try:
            active_audio = None
            active_sec = 0.0
            sr = 16000
            if audio_path.lower().endswith(".wav"):
                samples, sr = load_wav_as_float32(audio_path)
                active_audio, active_sec, peak = trim_active_speech(samples, sr)
                if active_sec < 0.28 or peak < 0.01:
                    print(
                        json.dumps({"id": req_id, "ok": True, "text": "", "embedding": None, "audio_sec": 0.0}, ensure_ascii=False),
                        flush=True,
                    )
                    continue
                audio_input = active_audio
            else:
                audio_input = audio_path

            kwargs = {
                "path_or_hf_repo": MODEL_REPO,
                "language": "zh",
                "condition_on_previous_text": False,
                "temperature": (0.0, 0.2, 0.4),
                "compression_ratio_threshold": 1.8,
                "logprob_threshold": -0.95,
                "no_speech_threshold": 0.55,
            }
            safe_prompt = sanitize_prompt(prompt)
            if safe_prompt:
                kwargs["initial_prompt"] = safe_prompt

            result = mlx_whisper.transcribe(audio_input, **kwargs)
            text = extract_clean_text_from_result(result)

            embedding = None
            if text and want_vp and active_audio is not None and speaker_extractor is not None:
                try:
                    embedding, active_sec = extract_voiceprint(speaker_extractor, active_audio, active_sec, sr)
                except Exception:
                    embedding = None

            print(
                json.dumps(
                    {
                        "id": req_id,
                        "ok": True,
                        "text": text,
                        "embedding": embedding,
                        "audio_sec": active_sec,
                    },
                    ensure_ascii=False,
                ),
                flush=True,
            )
        except Exception as exc:
            print(json.dumps({"id": req_id, "ok": False, "error": str(exc)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
