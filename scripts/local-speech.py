# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["faster-whisper==1.2.1", "av==16.1.0", "fastapi", "python-multipart", "uvicorn"]
# ///
"""可选本机语音服务。用 uv run scripts/local-speech.py 启动，首次运行下载 Whisper small。"""
from io import BytesIO
from typing import Literal

import av
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Request, Response
from faster_whisper import WhisperModel

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
recognizer = WhisperModel("small", device="cpu", compute_type="int8", cpu_threads=3)


@app.middleware("http")
async def local_requests(request: Request, call_next):
    origin = request.headers.get("origin", "")
    if request.headers.get("host") != "127.0.0.1:18182" or (origin and not origin.startswith("chrome-extension://")):
        return Response(status_code=403)
    size = request.headers.get("content-length", "")
    if not size.isdecimal() or int(size) > 1024 * 1024:
        return Response(status_code=413)
    return await call_next(request)


@app.post("/v1/audio/transcriptions")
def transcribe(
    file: bytes = File(),
    language: Literal["zh", "en"] = Form(),
    model: Literal["Systran/faster-whisper-small"] = Form(),
):
    if not file.startswith(b"\x1a\x45\xdf\xa3"):
        raise HTTPException(400, "Expected WebM audio")
    try:
        segments, _ = recognizer.transcribe(
            BytesIO(file), language=language, beam_size=1, condition_on_previous_text=False, vad_filter=True
        )
        return {"text": "".join(segment.text for segment in segments).strip()}
    except (av.FFmpegError, ValueError):
        raise HTTPException(400, "Invalid audio")


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=18182, access_log=False)
