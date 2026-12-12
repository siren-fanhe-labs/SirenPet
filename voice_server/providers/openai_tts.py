#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""OpenAI 兼容 TTS 后端（支持 OpenAI / SiliconFlow / Fish / Kokoro-FastAPI 等 /v1/audio/speech）。"""

from __future__ import annotations

from typing import Any, AsyncIterator

import httpx

from providers.base import BaseTTSProvider, TTSRequest, make_wav_header


class OpenAITTSProvider(BaseTTSProvider):
    name = "openai_tts"
    sample_rate = 24000

    def __init__(self, config: dict[str, Any]):
        super().__init__(config)
        cfg = (config.get("tts") or {}).get("openai_tts") or {}
        self.base_url = str(
            cfg.get("base_url") or "https://api.openai.com/v1/audio/speech"
        ).strip()
        self.api_key = str(cfg.get("api_key") or "").strip()
        self.model = str(cfg.get("model") or "gpt-4o-mini-tts").strip()
        self.default_voice = str(cfg.get("voice") or "nova").strip()
        self.response_format = str(cfg.get("response_format") or "wav").strip().lower()
        self._client = httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0))

    async def shutdown(self) -> None:
        await self._client.aclose()

    async def synthesize_stream(self, req: TTSRequest) -> AsyncIterator[bytes]:
        voice = req.voice or self.active_voice
        voice_name = (
            (voice.openai_voice if voice and voice.openai_voice else "") or self.default_voice
        )
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        fmt = "pcm" if self.response_format == "pcm" else "wav"
        payload = {
            "model": self.model,
            "input": req.text,
            "voice": voice_name,
            "response_format": fmt,
        }
        async with self._client.stream("POST", self.base_url, headers=headers, json=payload) as resp:
            if resp.status_code >= 400:
                body = (await resp.aread()).decode("utf-8", errors="replace")
                raise RuntimeError(f"OpenAI TTS HTTP {resp.status_code}: {body[:200]}")
            if fmt == "pcm":
                yield make_wav_header(sample_rate=self.sample_rate)
            async for chunk in resp.aiter_bytes(chunk_size=4096):
                if chunk:
                    yield chunk

    def status_info(self) -> dict[str, Any]:
        info = super().status_info()
        info["base_url"] = self.base_url
        info["model"] = self.model
        return info
