#!/bin/sh
# Starts the audio server (STT + TTS) on 127.0.0.1:8880.
# First run creates the venv and downloads the Kokoro model files (~340 MB);
# Whisper downloads itself into ~/.cache/huggingface on first use.
set -e
cd "$(dirname "$0")"

if [ ! -x .venv/bin/python ]; then
  "${PYTHON:-python3.12}" -m venv .venv
  .venv/bin/pip install -q --upgrade pip
  .venv/bin/pip install -q -r requirements.txt
fi

RELEASE=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
mkdir -p models
for f in kokoro-v1.0.onnx voices-v1.0.bin; do
  [ -s "models/$f" ] || curl -fL --progress-bar -o "models/$f" "$RELEASE/$f"
done

export PYTHONWARNINGS=ignore
exec .venv/bin/python audio_server.py
