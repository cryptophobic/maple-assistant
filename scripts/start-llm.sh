#!/bin/sh
# Starts LM Studio's server and loads the chat model. The server does not start
# on its own after a reboot, even when the LM Studio app is open.
set -e
LMS="${LMS:-$HOME/.lmstudio/bin/lms}"
MODEL="${LLM_MODEL:-google/gemma-4-12b-qat}"
"$LMS" server start --port 1234
"$LMS" ps | grep -q "$MODEL" || "$LMS" load "$MODEL" --context-length "${LLM_CONTEXT:-16384}" --yes >/dev/null
"$LMS" ps
