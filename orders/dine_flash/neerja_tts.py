"""
Dine Flash ONLY — Neerja speech synthesis matching the recorded announcement clips.

The recorded clips in static/orders/audio/dine_flash/voice/ were made with Microsoft's
en-IN-NeerjaNeural voice at rate -6% (verified by waveform comparison). Anything spoken
next to them — the restaurant name, or a new phrase clip — must use the same voice, rate
and level: 22050 Hz mono 16-bit, trimmed on 10 ms frames, whole-clip RMS ≈ 7200 with a
soft limiter (the recorded clips measure RMS 6829-7632, peaks up to 31997).

`synthesize_clip` calls Microsoft's online TTS service: the text leaves this server.
It speaks with Neerja unless another edge-tts voice / rate is passed (orders.dine_flash.voice_profiles);
the trim and level processing is the same for every voice.
No Django imports here, so the clip generator can use it from the command line.
"""
from __future__ import annotations

import array
import asyncio
import math
import os
import ssl
import sys

VOICE = "en-IN-NeerjaNeural"
RATE = "-6%"
SAMPLE_RATE = 22050
PIPELINE_VERSION = "1"            # bump when anything below changes the produced audio

FRAME = 220                       # 10 ms at 22050 Hz
LEAD_FRAMES = 3
TAIL_FRAMES = 5
TRIM_THRESHOLD = 0.01            # of the loudest frame (calibrated against the recorded clips)
TARGET_RMS = 7250.0
MAX_GAIN = 6.0
LIMIT_CEILING = 32000.0
SYNTH_TIMEOUT_S = 12.0


class SynthesisError(RuntimeError):
    pass


def _ssl_context():
    import certifi

    ctx = ssl.create_default_context(cafile=certifi.where())
    extra = os.environ.get("SSL_CERT_FILE") or os.environ.get("REQUESTS_CA_BUNDLE")
    if extra and os.path.exists(extra):
        ctx.load_verify_locations(cafile=extra)
    return ctx


async def _stream_mp3(text: str, voice: str = VOICE, rate: str = RATE) -> bytes:
    import edge_tts

    try:
        edge_tts.communicate.SSL_CTX = _ssl_context()   # corporate CA bundles (as in Food Flash)
    except Exception:
        pass
    buf = bytearray()
    async for chunk in edge_tts.Communicate(text, voice, rate=rate).stream():
        if chunk.get("type") == "audio":
            buf.extend(chunk["data"])
    return bytes(buf)


def _fetch_mp3(text: str, timeout: float, voice: str = VOICE, rate: str = RATE) -> bytes:
    async def run():
        return await asyncio.wait_for(_stream_mp3(text, voice, rate), timeout)

    # Always a private event loop: callers are plain threads, never request handlers.
    return asyncio.run(run())


def decode_mp3(mp3: bytes) -> array.array:
    import miniaudio

    decoded = miniaudio.decode(
        mp3, nchannels=1, sample_rate=SAMPLE_RATE, output_format=miniaudio.SampleFormat.SIGNED16
    )
    return array.array("h", decoded.samples)


def trim(samples) -> array.array:
    """Keep the voiced 10 ms frames plus a short lead (30 ms) and tail (50 ms)."""
    n_frames = len(samples) // FRAME
    if n_frames == 0:
        return array.array("h", samples)
    energies = []
    for f in range(n_frames):
        seg = samples[f * FRAME:(f + 1) * FRAME]
        energies.append(math.sqrt(sum(s * s for s in seg) / FRAME))
    threshold = max(60.0, TRIM_THRESHOLD * max(energies))
    voiced = [i for i, e in enumerate(energies) if e >= threshold]
    if not voiced:
        return array.array("h")
    start = max(0, voiced[0] - LEAD_FRAMES) * FRAME
    end = min(n_frames, voiced[-1] + 1 + TAIL_FRAMES) * FRAME
    return array.array("h", samples[start:end])


def normalize(samples) -> array.array:
    """Whole-clip RMS to TARGET_RMS after a soft limiter below full scale (no hard clipping)."""
    if not samples:
        return array.array("h")
    values = [float(s) for s in samples]
    rms = math.sqrt(sum(v * v for v in values) / len(values)) or 1.0
    gain = min(MAX_GAIN, TARGET_RMS / rms)
    limited = values
    for _ in range(4):  # the limiter lowers the RMS: re-aim the gain a few times
        limited = [LIMIT_CEILING * math.tanh((v * gain) / LIMIT_CEILING) for v in values]
        out_rms = math.sqrt(sum(v * v for v in limited) / len(limited)) or 1.0
        gain = min(MAX_GAIN, gain * TARGET_RMS / out_rms)
    limited = [LIMIT_CEILING * math.tanh((v * gain) / LIMIT_CEILING) for v in values]
    return array.array("h", (max(-32767, min(32767, int(round(v)))) for v in limited))


def process(samples) -> array.array:
    return normalize(trim(samples))


def synthesize_clip(text: str, timeout: float = SYNTH_TIMEOUT_S, *, voice: str = VOICE, rate: str = RATE) -> array.array:
    """Text → processed 22050 Hz mono int16 samples. Raises SynthesisError on any failure."""
    text = " ".join(str(text or "").split())
    if not text:
        raise SynthesisError("empty text")
    try:
        mp3 = _fetch_mp3(text, timeout, voice, rate)
        if len(mp3) < 200:
            raise SynthesisError("empty audio from TTS service")
        samples = process(decode_mp3(mp3))
    except SynthesisError:
        raise
    except Exception as exc:
        raise SynthesisError(f"{type(exc).__name__}: {exc}") from exc
    if len(samples) < FRAME * 5:
        raise SynthesisError("synthesized audio too short")
    return samples


def write_wav(path, samples) -> None:
    """Atomic write of a 22050 Hz mono 16-bit WAV (temp file in the same folder, then replace)."""
    import tempfile
    import wave

    directory = os.path.dirname(str(path))
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tts_", suffix=".wav", dir=directory)
    try:
        with os.fdopen(fd, "wb") as fh, wave.open(fh, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            pcm = array.array("h", samples)
            if sys.byteorder == "big":
                pcm.byteswap()  # WAV is little-endian
            wf.writeframes(pcm.tobytes())
        os.chmod(tmp, 0o644)  # mkstemp creates 0600; static/media servers must be able to read it
        os.replace(tmp, str(path))
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
