#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""TTS Provider 统一抽象接口与音频工具函数。"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Any, AsyncIterator

from voice_registry import VoicePack


@dataclass
class TTSRequest:
    text: str
    text_lang: str = "zh"
    ref_audio_path: str = ""
    prompt_text: str = ""
    prompt_lang: str = "zh"
    text_split_method: str = "cut5"
    streaming_mode: int = 1
    emotion: str = ""
    voice: VoicePack | None = None
    cache: bool = False


def make_wav_header(
    sample_rate: int = 32000,
    channels: int = 1,
    bits: int = 16,
    data_size: int = 0xFFFFFFFF,
) -> bytes:
    """生成标准 44 字节 16-bit PCM WAV 头；流式传输时长度写 0xFFFFFFFF。"""
    byte_rate = sample_rate * channels * bits // 8
    block_align = channels * bits // 8
    riff_size = 0xFFFFFFFF if data_size == 0xFFFFFFFF else (36 + data_size)
    return struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        riff_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits,
        b"data",
        data_size,
    )


class BaseTTSProvider:
    """所有 TTS 后端的统一基类；前端始终接收标准 16-bit PCM WAV 流。"""

    name: str = "base"
    sample_rate: int = 32000

    def __init__(self, config: dict[str, Any]):
        self.config = config or {}
        self.active_voice: VoicePack | None = None

    async def startup(self, voice: VoicePack | None = None) -> None:
        self.active_voice = voice

    async def switch_voice(self, voice: VoicePack) -> None:
        self.active_voice = voice

    async def prewarm_references(self, voice: VoicePack | None = None) -> int:
        """可选：后台空闲预提取音色包的全部情绪参考音频特征，返回本次新预热数量。"""
        return 0

    async def shutdown(self) -> None:
        return None

    def abort_current(self) -> None:
        """可选：在后台预热占锁时被前台实时请求抢占中断。"""
        return None

    async def synthesize_stream(self, req: TTSRequest) -> AsyncIterator[bytes]:
        raise NotImplementedError
        yield b""  # pragma: no cover

    def status_info(self) -> dict[str, Any]:
        return {
            "provider": self.name,
            "sample_rate": self.sample_rate,
            "voice": self.active_voice.id if self.active_voice else "",
        }
