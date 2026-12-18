"""OpenAI-compatible audio server: Kokoro (TTS) + Whisper on MLX (STT). English.

    ./start.sh                                 # http://127.0.0.1:8880/v1

Endpoints:
    POST /v1/audio/speech          {"input": "...", "voice": "af_heart", "response_format": "pcm"}
                                   response_format "pcm" + "sample_rate" -> raw s16le mono
    POST /v1/audio/transcriptions  multipart: file=<wav>, language=en
    GET  /v1/audio/voices
    GET  /health

Env:
    HOST               default 127.0.0.1 — there is no auth, so keep it on loopback
    PORT               default 8880
    WHISPER_MODEL      default mlx-community/whisper-large-v3-turbo
    TTS_DEFAULT_VOICE  default af_heart; used when a request names an unknown voice
"""
import io
import math
import os
import re
import threading
from concurrent.futures import ThreadPoolExecutor

import mlx_whisper
import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response
from kokoro_onnx import Kokoro
from pydantic import BaseModel
from scipy.signal import resample_poly

HERE = os.path.dirname(os.path.abspath(__file__))
WHISPER_MODEL = os.getenv("WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")
DEFAULT_VOICE = os.getenv("TTS_DEFAULT_VOICE", "af_heart")
STT_RATE = 16000
# Quiet speech sits around 0.01 RMS; a muted or idle mic is well under this.
SILENCE_RMS = 0.002

app = FastAPI(title="Kokoro + Whisper")
tts_lock = threading.Lock()

print("loading TTS ...")
kokoro = Kokoro(os.path.join(HERE, "models", "kokoro-v1.0.onnx"), os.path.join(HERE, "models", "voices-v1.0.bin"))
VOICES = sorted(kokoro.get_voices())

# Every MLX call runs on this one thread: MLX binds GPU streams to the thread that
# created them. It also serializes STT, so there is no separate lock.
print("loading whisper", WHISPER_MODEL, "...")
_mlx = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx-stt")
# Warm-up loads the weights and compiles kernels, so the first real turn does not pay for it.
_mlx.submit(
    mlx_whisper.transcribe, np.zeros(STT_RATE, dtype=np.float32), path_or_hf_repo=WHISPER_MODEL, language="en"
).result()
kokoro.create("Ready.", voice=DEFAULT_VOICE if DEFAULT_VOICE in VOICES else VOICES[0])
print("ready. voices:", len(VOICES))


# ------------------------------------------------------------------ TTS
_EMOJI = re.compile("[\U0001F300-\U0001FAFF\U00002600-\U000027BF\U0001F1E6-\U0001F1FF]+")


def clean(text: str) -> str:
    """Strip the markdown, URLs and emoji an LLM emits; they would be read out as words."""
    t = text
    t = re.sub(r"```.*?```", " ", t, flags=re.S)
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", t)  # [text](url) -> text
    t = re.sub(r"https?://\S+|www\.\S+", " ", t)
    t = re.sub(r"^\s{0,3}#{1,6}\s*", "", t, flags=re.M)  # headings
    t = re.sub(r"^\s*[-*•]\s+", "", t, flags=re.M)  # bullets
    t = re.sub(r"[*_~]{1,3}", "", t)  # bold/italic/strike
    t = re.sub(r"[|#>]", " ", t)
    t = _EMOJI.sub("", t)
    t = re.sub(r"\s+", " ", t)
    return t.strip()


class SpeechRequest(BaseModel, extra="allow"):
    input: str
    model: str | None = None
    voice: str | None = None
    response_format: str | None = "wav"
    speed: float | None = 1.0
    # Not in the OpenAI API: output rate for response_format="pcm" (8000–48000).
    sample_rate: int | None = None


def encode_audio(wav: np.ndarray, rate: int, fmt: str | None, out_rate: int | None) -> tuple[bytes, str]:
    fmt = (fmt or "wav").lower()
    if fmt == "pcm":
        target = out_rate or rate
        if target != rate:
            g = math.gcd(target, rate)
            wav = resample_poly(wav, target // g, rate // g)
        pcm = (np.clip(wav, -1.0, 1.0) * 32767).astype("<i2")
        return pcm.tobytes(), f"audio/L16;rate={target};channels=1"
    sf_fmt, mime = {"mp3": ("MP3", "audio/mpeg"), "flac": ("FLAC", "audio/flac")}.get(fmt, ("WAV", "audio/wav"))
    buf = io.BytesIO()
    sf.write(buf, wav, rate, format=sf_fmt)
    return buf.getvalue(), mime


@app.post("/v1/audio/speech")
def speech(req: SpeechRequest):
    if req.sample_rate is not None and not 8000 <= req.sample_rate <= 48000:
        raise HTTPException(400, "sample_rate must be between 8000 and 48000")
    text = clean(req.input)
    voice = req.voice if req.voice in VOICES else DEFAULT_VOICE
    if not re.search(r"\w", text):
        wav, rate = np.zeros(4800, dtype=np.float32), 24000  # silent stub, not a 500
    else:
        speed = min(max(req.speed or 1.0, 0.7), 1.3)
        with tts_lock:
            wav, rate = kokoro.create(text, voice=voice, speed=speed, lang="en-us")
        print(f"[tts] voice={voice} {len(wav) / rate:.1f}s  <- {text[:80]!r}")
    data, mime = encode_audio(wav, rate, req.response_format, req.sample_rate)
    return Response(data, media_type=mime)


@app.get("/v1/audio/voices")
def voices():
    return {"voices": VOICES}


# ------------------------------------------------------------------ STT
@app.post("/v1/audio/transcriptions")
def transcriptions(  # sync: runs in the threadpool, so waiting on MLX does not block the event loop
    file: UploadFile = File(...),
    model: str | None = Form(None),
    language: str | None = Form("en"),
    prompt: str | None = Form(None),
):
    audio, rate = sf.read(io.BytesIO(file.file.read()), dtype="float32", always_2d=True)
    audio = audio.mean(axis=1)
    if rate != STT_RATE:
        g = math.gcd(STT_RATE, rate)
        audio = resample_poly(audio, STT_RATE // g, rate // g).astype(np.float32)
    # Whisper invents text on silence («Thank you.» for two seconds of zeros), and its own
    # no_speech_prob does not catch it. In a conversation that is a user turn nobody said.
    if float(np.sqrt(np.mean(audio**2))) < SILENCE_RMS:
        print(f"[stt] {len(audio) / STT_RATE:.1f}s -> silence")
        return {"text": ""}
    result = _mlx.submit(
        mlx_whisper.transcribe,
        audio,
        path_or_hf_repo=WHISPER_MODEL,
        language=language or None,
        initial_prompt=prompt,
        condition_on_previous_text=False,
    ).result()
    text = result.get("text", "").strip()
    print(f"[stt] {len(audio) / STT_RATE:.1f}s -> {text!r}")
    return {"text": text}


# ------------------------------------------------------------------ misc
@app.get("/health")
def health():
    return {"ok": True, "whisper": WHISPER_MODEL, "voices": len(VOICES), "default_voice": DEFAULT_VOICE}


@app.exception_handler(Exception)
async def on_error(_, exc):
    print("ERROR:", repr(exc))
    return JSONResponse({"error": {"message": str(exc)}}, status_code=500)


if __name__ == "__main__":
    uvicorn.run(app, host=os.getenv("HOST", "127.0.0.1"), port=int(os.getenv("PORT", "8880")), log_level="warning")
