"""
Dine Flash Buffet ONLY — Windows speech fallback for the restaurant-name clip.

Used when Neerja (Microsoft online TTS through edge-tts) cannot produce the clip, for example
when the server has no route to speech.platform.bing.com. It is the Indian-English Windows path
of Food Flash's orders/views.py `render_vendor_voice_clip`: one PowerShell call (Heera through
Windows.Media.SpeechSynthesis, the Windows default voice when Heera is not installed), 12 s
timeout. The PowerShell script and `_resample_pcm16_mono` are copied from there; only the text
differs: the name, never "from <name>".

Nothing is written here. `synthesize_clip` returns processed 22050 Hz mono int16 samples (the
same trim / level pipeline as the Neerja clips, so the Buffet composer accepts them) or raises
WindowsSpeechError. It only runs on Windows; elsewhere it raises immediately.
"""
from __future__ import annotations

import array
import html
import logging
import os
import struct
import subprocess
import sys
import tempfile
import wave

from orders.dine_flash import neerja_tts

logger = logging.getLogger(__name__)

WINDOWS_TIMEOUT_S = 12.0  # per PowerShell call, as in Food Flash (timeout=12)


class WindowsSpeechError(RuntimeError):
    pass


def is_supported() -> bool:
    return sys.platform == "win32"


def _resample_pcm16_mono(samples, src_rate, dst_rate=22050):
    """Linear resample (copied from Food Flash orders/views.py)."""
    if src_rate == dst_rate or not samples:
        return samples
    ratio = src_rate / float(dst_rate)
    out_len = max(1, int(round(len(samples) / ratio)))
    n_max = len(samples) - 1
    out = []
    for i in range(out_len):
        pos = i * ratio
        idx = int(pos)
        if idx >= n_max:
            out.append(samples[n_max])
        else:
            frac = pos - idx
            out.append(int(round(samples[idx] * (1.0 - frac) + samples[idx + 1] * frac)))
    return out


def _ps_quote(path: str) -> str:
    return path.replace("'", "''")


def _heera_script(raw_path: str, name_ssml: str) -> str:
    """Food Flash's Indian-English branch (Heera; the default Windows voice when Heera is absent)."""
    ssml_text = (
        '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-IN">'
        f'<prosody rate="0.92"><emphasis level="moderate">{name_ssml}</emphasis></prosody>'
        '</speak>'
    )
    return (
        "Add-Type -AssemblyName System.Runtime.WindowsRuntime; "
        "[Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime] | Out-Null; "
        "[Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null; "
        "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { "
        "$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]; "
        "function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }; "
        "$s = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer; "
        "$v = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices | Where-Object { $_.DisplayName -like '*Heera*' } | Select-Object -First 1; "
        "if ($v) { $s.Voice = $v }; "
        f"$ssml = @'\n{ssml_text}\n'@; "
        "$st = Await ($s.SynthesizeSsmlToStreamAsync($ssml)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream]); "
        "$sz = [uint32]$st.Size; "
        "$rd = New-Object Windows.Storage.Streams.DataReader($st.GetInputStreamAt(0)); "
        "Await ($rd.LoadAsync($sz)) ([uint32]) | Out-Null; "
        "$bytes = New-Object byte[] $sz; $rd.ReadBytes($bytes); "
        f"[System.IO.File]::WriteAllBytes('{_ps_quote(raw_path)}', $bytes)"
    )


def _tail(data, limit=300) -> str:
    """PowerShell's stderr as one ASCII line (log handlers on Windows may be cp1252)."""
    text = (data or b"").decode("utf-8", errors="replace") if isinstance(data, bytes) else str(data or "")
    return " ".join(text.split()).encode("ascii", "replace").decode("ascii")[:limit]


def _run_powershell(script: str, raw_path: str):
    """Run one engine → (int16 samples, sample rate). Always removes the temp file."""
    try:
        try:
            subprocess.run(
                ["powershell", "-NoProfile", "-Command", script],
                check=True,
                timeout=WINDOWS_TIMEOUT_S,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
        except subprocess.CalledProcessError as exc:
            raise WindowsSpeechError(f"PowerShell exit {exc.returncode}: {_tail(exc.stderr) or 'no error output'}") from exc
        except subprocess.TimeoutExpired as exc:
            raise WindowsSpeechError(f"PowerShell timed out after {WINDOWS_TIMEOUT_S:g}s: {_tail(exc.stderr)}".rstrip(": ")) from exc
        except FileNotFoundError as exc:
            raise WindowsSpeechError("powershell executable not found on PATH") from exc
        with wave.open(raw_path, "rb") as wf:
            channels, rate = wf.getnchannels(), wf.getframerate()
            if wf.getsampwidth() != 2:
                raise WindowsSpeechError(f"unexpected sample width {wf.getsampwidth()}")
            frames = wf.readframes(wf.getnframes())
    finally:
        try:
            os.remove(raw_path)
        except OSError:
            pass
    samples = list(struct.unpack("<" + "h" * (len(frames) // 2), frames))
    if channels > 1:
        samples = samples[::channels]
    return samples, rate


def synthesize_clip(text: str) -> array.array:
    """
    Text → processed 22050 Hz mono int16 samples through one Heera PowerShell call (limited by
    WINDOWS_TIMEOUT_S). Raises WindowsSpeechError with the reason.
    """
    if not is_supported():
        raise WindowsSpeechError("Windows speech is only available on Windows")
    text = " ".join(str(text or "").split())
    if not text:
        raise WindowsSpeechError("empty text")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
        raw_path = tf.name
    try:
        samples, rate = _run_powershell(_heera_script(raw_path, html.escape(text)), raw_path)
        samples = _resample_pcm16_mono(samples, rate, neerja_tts.SAMPLE_RATE)
        processed = neerja_tts.process(array.array("h", samples))
    except WindowsSpeechError:
        raise
    except Exception as exc:
        raise WindowsSpeechError(f"{type(exc).__name__}: {_tail(str(exc))}") from exc
    if len(processed) < neerja_tts.FRAME * 5:
        raise WindowsSpeechError("synthesized audio too short")
    return processed
