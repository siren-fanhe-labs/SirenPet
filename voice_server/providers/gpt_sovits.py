#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""原生 GPT-SoVITS（api_v2.py）代理后端：支持流式转发与热切换权重。"""

from __future__ import annotations

from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import urlparse

import httpx

from providers.base import BaseTTSProvider, TTSRequest
from voice_registry import VoicePack


class GptSovitsProvider(BaseTTSProvider):
    name = "gpt_sovits"
    sample_rate = 32000

    def __init__(self, config: dict[str, Any]):
        super().__init__(config)
        gsv_cfg = (config.get("tts") or {}).get("gpt_sovits") or {}
        self.upstream_url = str(
            gsv_cfg.get("upstream_url") or "http://127.0.0.1:9881/tts"
        ).strip()
        parsed = urlparse(self.upstream_url)
        self.upstream_origin = f"{parsed.scheme}://{parsed.netloc}"
        self._client = httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=5.0))

    async def switch_voice(self, voice: VoicePack) -> None:
        self.active_voice = voice
        if not voice.has_native:
            return
        try:
            r1 = await self._client.get(
                f"{self.upstream_origin}/set_gpt_weights",
                params={"weights_path": str(voice.native_ckpt)},
            )
            r2 = await self._client.get(
                f"{self.upstream_origin}/set_sovits_weights",
                params={"weights_path": str(voice.native_pth)},
            )
            print(
                f"[gpt_sovits] 切换权重 voice={voice.id} "
                f"gpt={r1.status_code} sovits={r2.status_code}"
            )
        except Exception as exc:  # noqa: BLE001
            print(f"[gpt_sovits] 切换上游权重失败（请确认原生 api_v2.py 已启动）: {exc}")

    async def shutdown(self) -> None:
        await self._client.aclose()

    async def synthesize_stream(self, req: TTSRequest) -> AsyncIterator[bytes]:
        voice = req.voice or self.active_voice
        ref_path = req.ref_audio_path
        prompt_text = req.prompt_text
        if (not ref_path or not Path(ref_path).is_file()) and voice:
            ref_path, fallback_prompt = voice.resolve_ref(req.emotion)
            if not prompt_text:
                prompt_text = fallback_prompt

        payload = {
            "text": req.text,
            "text_lang": req.text_lang or "zh",
            "ref_audio_path": ref_path,
            "prompt_text": prompt_text,
            "prompt_lang": req.prompt_lang or "zh",
            "text_split_method": req.text_split_method or "cut5",
            "streaming_mode": req.streaming_mode,
        }
        async with self._client.stream("POST", self.upstream_url, json=payload) as resp:
            if resp.status_code >= 400:
                body = (await resp.aread()).decode("utf-8", errors="replace")
                raise RuntimeError(f"GPT-SoVITS HTTP {resp.status_code}: {body[:200]}")
            async for chunk in resp.aiter_bytes(chunk_size=4096):
                if chunk:
                    yield chunk

    def status_info(self) -> dict[str, Any]:
        info = super().status_info()
        info["upstream_url"] = self.upstream_url
        return info
