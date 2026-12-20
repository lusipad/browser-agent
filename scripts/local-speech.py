# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["faster-whisper==1.2.1", "av==16.1.0", "fastapi", "python-multipart", "uvicorn"]
# ///
"""用 uv run scripts/local-speech.py 启动本机 Whisper，Windows 可用系统音色生成语音。"""
import os
import subprocess
from io import BytesIO
from typing import Literal

import av
import uvicorn
from fastapi import Body, FastAPI, File, Form, HTTPException, Request, Response
from faster_whisper import WhisperModel

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
threads = min(6, max(1, (os.cpu_count() or 6) // 2))
recognizer = WhisperModel("small", device="cpu", compute_type="int8", cpu_threads=threads)

# 仅运行固定程序。语言和正文通过标准输入传递，Speak(string) 按纯文本读入，音频只写入内存。
WINDOWS_SPEECH = r"""
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
$language = [Console]::ReadLine()
$text = [Console]::In.ReadToEnd()
Add-Type -AssemblyName System.Speech
$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
$stream = [IO.MemoryStream]::new()
try {
    $voice = $synth.GetInstalledVoices() | Where-Object {
        $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq $language
    } | Select-Object -First 1
    if (!$voice) { exit 2 }
    $synth.SelectVoice($voice.VoiceInfo.Name)
    $synth.SetOutputToWaveStream($stream)
    $synth.Speak($text)
    $synth.SetOutputToNull()
    $stream.WriteTo([Console]::OpenStandardOutput())
} finally {
    $synth.Dispose()
    $stream.Dispose()
}
"""


@app.middleware("http")
async def local_requests(request: Request, call_next):
    origin = request.headers.get("origin", "")
    if request.headers.get("host") != "127.0.0.1:18182" or (origin and not origin.startswith("chrome-extension://")):
        return Response(status_code=403)
    size = request.headers.get("content-length", "")
    if not size.isdecimal() or int(size) > 1024 * 1024:
        return Response(status_code=413)
    return await call_next(request)


@app.post("/v1/audio/speech")
def synthesize(
    text: str = Body(alias="input", min_length=1, max_length=240),
    language: Literal["zh", "en"] = Body(),
):
    if not text.strip() or "\0" in text:
        raise HTTPException(422, "Expected non-empty text")
    if os.name != "nt":
        raise HTTPException(503, "Local speech synthesis requires Windows")
    shell = os.path.join(os.environ["SystemRoot"], "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    try:
        result = subprocess.run(
            [shell, "-NoProfile", "-NonInteractive", "-Command", WINDOWS_SPEECH],
            input=(language + "\n" + text).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW,
            timeout=8,
        )
    except subprocess.TimeoutExpired:
        raise HTTPException(504, "Local speech synthesis timed out")
    except OSError:
        raise HTTPException(503, "Windows speech synthesis unavailable")
    if result.returncode == 2:
        raise HTTPException(503, "No installed voice for this language")
    if result.returncode or not result.stdout.startswith(b"RIFF"):
        raise HTTPException(503, "Could not synthesize speech")
    return Response(result.stdout, media_type="audio/wav", headers={"Cache-Control": "no-store"})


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
