#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Edge-TTS 免本地模型在线后端（输出标准 24kHz 16-bit PCM WAV 流，前端无需改动）。"""

from __future__ import annotations

import asyncio
import io
import shutil
import subprocess
from typing import Any, AsyncIterator

from providers.base import BaseTTSProvider, TTSRequest, make_wav_header

EDGE_SAMPLE_RATE = 24000


def _decode_mp3_to_pcm_sync(mp3_bytes: bytes, sample_rate: int = EDGE_SAMPLE_RATE) -> bytes:
    """将 Edge-TTS 返回的 MP3 解码为 16-bit 单声道小端 PCM。优先 PyAV，回退 ffmpeg。"""
    try:
        import av  # type: ignore

        container = av.open(io.BytesIO(mp3_bytes), format="mp3")
        resampler = av.audio.resampler.AudioResampler(
            format="s16", layout="mono", rate=sample_rate
        )
        chunks: list[bytes] = []
        for frame in container.decode(audio=0):
            for out_frame in resampler.resample(frame):
                chunks.append(bytes(out_frame.planes[0]))
        for out_frame in resampler.resample(None):
            chunks.append(bytes(out_frame.planes[0]))
        return b"".join(chunks)
    except ImportError:
        pass

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError(
            "Edge-TTS 需要将 MP3 解码为 PCM WAV：请安装 `pip install av` 或将 `ffmpeg` 加入 PATH。"
        )
    proc = subprocess.run(
        [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "mp3",
            "-i",
            "pipe:0",
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            "-ac",
            "1",
            "-ar",
            str(sample_rate),
            "pipe:1",
        ],
        input=mp3_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg 解码 MP3 失败: {err}")
    return proc.stdout


class EdgeTTSProvider(BaseTTSProvider):
    name = "edge_tts"
    sample_rate = EDGE_SAMPLE_RATE

    def __init__(self, config: dict[str, Any]):
        super().__init__(config)
        edge_cfg = (config.get("tts") or {}).get("edge_tts") or {}
        self.default_voice = str(edge_cfg.get("voice") or "zh-CN-XiaoyiNeural").strip()
        self.rate = str(edge_cfg.get("rate") or "+0%").strip()
        self.pitch = str(edge_cfg.get("pitch") or "+0Hz").strip()

    async def synthesize_stream(self, req: TTSRequest) -> AsyncIterator[bytes]:
        try:
            import edge_tts  # type: ignore
        except ImportError as exc:
            raise RuntimeError("缺少 edge-tts 依赖，请运行: pip install edge-tts") from exc

        voice = req.voice or self.active_voice
        edge_voice = (voice.edge_voice if voice and voice.edge_voice else "") or self.default_voice

        comm = edge_tts.Communicate(
            req.text,
            voice=edge_voice,
            rate=self.rate,
            pitch=self.pitch,
        )
        mp3_parts: list[bytes] = []
        async for chunk in comm.stream():
            if chunk.get("type") == "audio" and chunk.get("data"):
                mp3_parts.append(chunk["data"])

        if not mp3_parts:
            raise RuntimeError("Edge-TTS 未返回音频数据")

        pcm = await asyncio.to_thread(_decode_mp3_to_pcm_sync, b"".join(mp3_parts), self.sample_rate)
        yield make_wav_header(sample_rate=self.sample_rate, data_size=len(pcm))
        # 分块吐出以兼容前端流式调度
        step = 16384
        for offset in range(0, len(pcm), step):
            yield pcm[offset : offset + step]

    def status_info(self) -> dict[str, Any]:
        info = super().status_info()
        info["edge_voice"] = (
            self.active_voice.edge_voice
            if self.active_voice and self.active_voice.edge_voice
            else self.default_voice
        )
        return info
