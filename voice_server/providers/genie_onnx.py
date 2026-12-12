#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Genie-TTS 本地 ONNX 语音后端（支持运行期热切换外置 voices/<id>/onnx 音色包）。"""

from __future__ import annotations

import asyncio
import logging
import os
import threading
from pathlib import Path
from typing import Any, AsyncIterator

import numpy as np

from providers.base import BaseTTSProvider, TTSRequest, make_wav_header
from voice_registry import VoicePack

SUPPORTED_AUDIO_EXTS = {".wav", ".flac", ".ogg", ".aiff", ".aif"}
WARMUP_TEXT = "在的"
# 单次文本长度不超过该阈值时交给模型一次性自然合成，不再被 TextSplitter 二次按句号拆碎
NO_INTERNAL_SPLIT_MAX_CHARS = 45


def trim_pcm_silence(pcm: bytes, sample_rate: int = 32000, pad_ms: int = 60, threshold: float = 0.004) -> bytes:
    """裁掉 Genie 每段开头（前置句号导致）与结尾多余的死静音，只保留自然气口。"""
    if not pcm or len(pcm) < 4:
        return pcm
    usable = len(pcm) - (len(pcm) % 2)
    samples = np.frombuffer(pcm[:usable], dtype="<i2")
    if samples.size == 0:
        return pcm
    peak_i16 = int(32768 * threshold)
    active = np.where(np.abs(samples) >= peak_i16)[0]
    if active.size == 0:
        return b""
    pad = int(sample_rate * pad_ms / 1000)
    start = max(0, int(active[0]) - pad)
    end = min(samples.size, int(active[-1]) + 1 + pad)
    return samples[start:end].tobytes()

_PATCHED = False
_TONE_BUG_SEEN = threading.Event()


class _ToneBugHandler(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        exc_info = record.exc_info
        if exc_info and exc_info[0] is not None and issubclass(exc_info[0], IndexError):
            _TONE_BUG_SEEN.set()


def select_onnx_providers(available: list[str], override: str = "") -> list[str]:
    """选择 ONNX 后端：auto 优先 GPU（CUDA -> DirectML -> CPU）；cpu/gpu 可强制指定。"""
    alias = {
        "": "",
        "auto": "",
        "cpu": "CPUExecutionProvider",
        "gpu": "__GPU__",
        "cuda": "CUDAExecutionProvider",
        "dml": "DmlExecutionProvider",
        "directml": "DmlExecutionProvider",
    }
    target = alias.get(override.strip().lower(), override.strip())

    if target == "__GPU__":
        for name in ("CUDAExecutionProvider", "DmlExecutionProvider"):
            if name in available:
                return [name, "CPUExecutionProvider"]
        return ["CPUExecutionProvider"]

    if target:
        if target in available:
            if target == "CPUExecutionProvider":
                return ["CPUExecutionProvider"]
            return [target, "CPUExecutionProvider"]

    for name in ("CUDAExecutionProvider", "DmlExecutionProvider"):
        if name in available:
            return [name, "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]


def _apply_genie_patches() -> None:
    global _PATCHED
    if _PATCHED:
        return
    _PATCHED = True

    logging.getLogger("genie_tts.Core.TTSPlayer").addHandler(_ToneBugHandler())

    # 补丁 1：ToneSandhi 遇到「嗯 / 呣」空韵母时的 IndexError 越界
    from genie_tts.G2P.Chinese.ToneSandhi import ToneSandhi
    from pypinyin import Style, lazy_pinyin

    def _safe_merge_continuous_three_tones_2(self, seg):
        new_seg = []
        sub_finals_list = [
            lazy_pinyin(word, neutral_tone_with_five=True, style=Style.FINALS_TONE3)
            for (word, pos) in seg
        ]
        merge_last = [False] * len(seg)
        for i, (word, pos) in enumerate(seg):
            prev_last = sub_finals_list[i - 1][-1] if i > 0 and sub_finals_list[i - 1] else ""
            cur_first = sub_finals_list[i][0] if sub_finals_list[i] else ""
            if (
                i - 1 >= 0
                and prev_last
                and prev_last[-1] == "3"
                and cur_first
                and cur_first[-1] == "3"
                and not merge_last[i - 1]
            ):
                if not self._is_reduplication(seg[i - 1][0]) and len(seg[i - 1][0]) + len(seg[i][0]) <= 3:
                    new_seg[-1][0] = new_seg[-1][0] + seg[i][0]
                    merge_last[i] = True
                else:
                    new_seg.append([word, pos])
            else:
                new_seg.append([word, pos])
        return new_seg

    ToneSandhi._merge_continuous_three_tones_2 = _safe_merge_continuous_three_tones_2

    # 补丁 2：前端打断触发 stop_event 时，t2s_cpu 返回 None 导致的 TypeError
    from genie_tts.Core.Inference import GENIE

    original_tts = GENIE.tts

    def _safe_genie_tts(self, *args, **kwargs):
        try:
            return original_tts(self, *args, **kwargs)
        except TypeError:
            if self.stop_event.is_set():
                return None
            raise

    GENIE.tts = _safe_genie_tts


class GenieOnnxProvider(BaseTTSProvider):
    name = "genie_onnx"
    sample_rate = 32000

    def __init__(self, config: dict[str, Any], repo_root: Path):
        super().__init__(config)
        self.repo_root = repo_root
        self._genie = None
        self._tts_client = None
        self._tts_player = None
        self._model_manager = None
        self._clear_queue = None
        self._loaded_character: str = ""
        self._last_ref_key: tuple[str, str, str, str] | None = None
        self._providers: list[str] = ["CPUExecutionProvider"]

    def _ensure_imported(self) -> None:
        if self._genie is not None:
            return

        data_dir = Path(
            os.environ.get("GENIE_DATA_DIR", str(self.repo_root / "GenieData"))
        ).expanduser()
        if not data_dir.is_absolute():
            data_dir = (self.repo_root / data_dir).resolve()
        else:
            data_dir = data_dir.resolve()
        os.environ["GENIE_DATA_DIR"] = str(data_dir)
        if not data_dir.is_dir():
            raise RuntimeError(
                f"找不到 GenieData 目录: {data_dir}。"
                "请下载 GenieData 或在 config.json 切换 tts.provider 为 edge_tts / openai_tts。"
            )

        import onnxruntime as ort
        import genie_tts as genie
        from genie_tts.Core.Inference import tts_client
        from genie_tts.Core.TTSPlayer import tts_player
        from genie_tts.ModelManager import model_manager
        from genie_tts.Utils.Utils import clear_queue

        _apply_genie_patches()

        override = os.environ.get("GENIE_ONNX_PROVIDER") or str(
            (self.config.get("tts") or {}).get("device", "auto")
        )
        self._providers = select_onnx_providers(ort.get_available_providers(), override)
        model_manager.providers = self._providers
        print(f"[genie_onnx] providers={self._providers}")

        self._genie = genie
        self._tts_client = tts_client
        self._tts_player = tts_player
        self._model_manager = model_manager
        self._clear_queue = clear_queue

    def _load_voice_sync(self, voice: VoicePack) -> None:
        self._ensure_imported()
        if not voice.has_onnx or not voice.onnx_dir:
            raise RuntimeError(f"音色包 {voice.id} 缺少完整 ONNX 模型目录: {voice.onnx_dir}")

        if self._loaded_character and self._loaded_character != voice.id:
            try:
                self._genie.stop()
            except Exception:
                pass
            if hasattr(self._genie, "unload_character"):
                try:
                    self._genie.unload_character(self._loaded_character)
                except Exception:
                    pass

        print(f"[genie_onnx] 加载音色 id={voice.id} lang={voice.language} dir={voice.onnx_dir}")
        self._genie.load_character(
            character_name=voice.id,
            onnx_model_dir=str(voice.onnx_dir),
            language=voice.language,
        )
        if self._providers[0] != "CPUExecutionProvider" and self._model_manager.get(voice.id) is None:
            print("[genie_onnx] GPU 后端加载失败，回退 CPU 重试……")
            self._providers = ["CPUExecutionProvider"]
            self._model_manager.providers = self._providers
            self._genie.load_character(
                character_name=voice.id,
                onnx_model_dir=str(voice.onnx_dir),
                language=voice.language,
            )

        if self._model_manager.get(voice.id) is None:
            raise RuntimeError(f"Genie 模型加载失败: {voice.onnx_dir}")

        self._loaded_character = voice.id
        self._last_ref_key = None
        self.active_voice = voice

    async def startup(self, voice: VoicePack | None = None) -> None:
        self.active_voice = voice
        if voice is None or not voice.has_onnx:
            print("[genie_onnx] 启动时未找到可用 ONNX 音色包，等待放入 voices/<id>/onnx/ 后热切换")
            return
        await asyncio.to_thread(self._load_voice_sync, voice)
        await self._warmup(voice)

    async def _warmup(self, voice: VoicePack) -> None:
        ref_path, prompt_text = voice.resolve_ref()
        if not ref_path or not prompt_text:
            return
        try:
            self._genie.set_reference_audio(
                character_name=voice.id,
                audio_path=ref_path,
                audio_text=prompt_text,
                language=voice.language,
            )
            self._last_ref_key = (voice.id, str(Path(ref_path).resolve()), prompt_text, voice.language)

            async def _run():
                async for _ in self._genie.tts_async(
                    character_name=voice.id,
                    text=WARMUP_TEXT,
                    play=False,
                    split_sentence=True,
                ):
                    pass

            await asyncio.wait_for(_run(), timeout=60)
            print(f"[genie_onnx] 预热完成 ({voice.id})")
        except Exception as exc:  # noqa: BLE001
            print(f"[genie_onnx] 预热跳过: {exc}")
            try:
                self._genie.stop()
            except Exception:
                pass

    async def switch_voice(self, voice: VoicePack) -> None:
        await asyncio.to_thread(self._load_voice_sync, voice)

    async def shutdown(self) -> None:
        if self._genie is not None:
            try:
                self._genie.stop()
            except Exception:
                pass

    async def synthesize_stream(self, req: TTSRequest) -> AsyncIterator[bytes]:
        voice = req.voice or self.active_voice
        if voice is None:
            raise RuntimeError("当前未加载任何 ONNX 音色包")
        if self._loaded_character != voice.id:
            await asyncio.to_thread(self._load_voice_sync, voice)

        ref_path = req.ref_audio_path
        prompt_text = req.prompt_text
        if not ref_path or not Path(ref_path).is_file():
            fallback_ref, fallback_prompt = voice.resolve_ref(req.emotion)
            ref_path = fallback_ref
            if not prompt_text:
                prompt_text = fallback_prompt

        if not ref_path or not Path(ref_path).is_file():
            raise RuntimeError(f"找不到参考音频: {ref_path}")
        if Path(ref_path).suffix.lower() not in SUPPORTED_AUDIO_EXTS:
            raise RuntimeError(f"不支持的参考音频格式: {Path(ref_path).suffix}")
        if not prompt_text:
            raise RuntimeError("缺少参考音频文本 prompt_text")

        _TONE_BUG_SEEN.clear()
        self._clear_queue(self._tts_player._text_queue)
        self._clear_queue(self._tts_player._audio_queue)
        self._tts_client.stop_event.clear()

        ref_lang = req.prompt_lang or voice.language
        ref_key = (voice.id, str(Path(ref_path).resolve()), prompt_text, ref_lang)
        if self._last_ref_key != ref_key:
            try:
                self._genie.set_reference_audio(
                    character_name=voice.id,
                    audio_path=ref_path,
                    audio_text=prompt_text,
                    language=ref_lang,
                )
                self._last_ref_key = ref_key
            except IndexError:
                self._last_ref_key = None
                print("[genie_onnx] 捕获到声调 Bug，跳过该片段")
                yield make_wav_header(sample_rate=self.sample_rate)
                return

        yield make_wav_header(sample_rate=self.sample_rate)

        completed = False
        use_internal_split = len(req.text) > NO_INTERNAL_SPLIT_MAX_CHARS
        try:
            try:
                async for chunk in self._genie.tts_async(
                    character_name=voice.id,
                    text=req.text,
                    play=False,
                    split_sentence=use_internal_split,
                ):
                    if chunk:
                        trimmed = trim_pcm_silence(chunk, sample_rate=self.sample_rate)
                        if trimmed:
                            yield trimmed
                if _TONE_BUG_SEEN.is_set():
                    print("[genie_onnx] 捕获到声调 Bug，跳过该片段")
                else:
                    completed = True
            except IndexError:
                print("[genie_onnx] 捕获到声调 Bug，跳过该片段")
        finally:
            if not completed:
                try:
                    self._genie.stop()
                except Exception as exc:  # noqa: BLE001
                    print("[genie_onnx] stop failed:", exc)

    def status_info(self) -> dict[str, Any]:
        info = super().status_info()
        info["providers"] = self._providers
        info["loaded_character"] = self._loaded_character
        return info
