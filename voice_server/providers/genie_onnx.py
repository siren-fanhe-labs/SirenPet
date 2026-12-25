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

from hardware_probe import recommended_cpu_intra_threads
from providers.base import BaseTTSProvider, TTSRequest, make_wav_header
from voice_registry import VoicePack

SUPPORTED_AUDIO_EXTS = {".wav", ".flac", ".ogg", ".aiff", ".aif"}
WARMUP_TEXT = "在的"
# 单次文本长度不超过该阈值时交给模型一次性自然合成，不再被 TextSplitter 二次按句号拆碎
NO_INTERNAL_SPLIT_MAX_CHARS = 45


def trim_pcm_silence(
    pcm: bytes,
    sample_rate: int = 32000,
    pad_ms: int = 60,
    threshold: float = 0.004,
    rms_threshold: float = 0.010,
    anchor_rms: float = 0.025,
    frame_ms: int = 20,
    gap_ms: int = 100,
) -> bytes:
    """裁掉 Genie 每段开头与结尾多余的死静音与孤立微弱气声，保留自然气口与正常清辅音起音。"""
    if not pcm or len(pcm) < 4:
        return pcm
    usable = len(pcm) - (len(pcm) % 2)
    samples = np.frombuffer(pcm[:usable], dtype="<i2")
    if samples.size == 0:
        return pcm

    frame_len = max(1, int(sample_rate * frame_ms / 1000))
    n_frames = samples.size // frame_len
    if n_frames >= 3:
        norm = samples[: n_frames * frame_len].astype(np.float32).reshape(n_frames, frame_len) / 32768.0
        frame_rms = np.sqrt(np.mean(norm * norm, axis=1))
        active_frames = np.where(frame_rms >= rms_threshold)[0]
        if active_frames.size > 0:
            first_f = int(active_frames[0])
            last_f = int(active_frames[-1])

            # 若开头低能气声与后续主语音之间存在 >= gap_ms 的静音断层，跳过这段孤立气声
            strong_frames = np.where(frame_rms >= anchor_rms)[0]
            if strong_frames.size > 0:
                anchor_f = int(strong_frames[0])
                gap_frames = max(2, int(round(gap_ms / frame_ms)))
                quiet_thresh = min(rms_threshold * 0.8, 0.008)
                run_start = -1
                skip_to_after_gap = -1
                for f in range(first_f, anchor_f):
                    if frame_rms[f] < quiet_thresh:
                        if run_start < 0:
                            run_start = f
                        if f - run_start + 1 >= gap_frames:
                            skip_to_after_gap = f + 1
                    else:
                        run_start = -1
                if skip_to_after_gap >= 0:
                    after = active_frames[active_frames >= skip_to_after_gap]
                    if after.size > 0:
                        first_f = int(after[0])

            pad = int(sample_rate * pad_ms / 1000)
            start = max(0, first_f * frame_len - pad)
            end = min(samples.size, (last_f + 1) * frame_len + pad)
            return samples[start:end].tobytes()

    # 回退：极短片段或整体音量极轻时使用原单点峰值阈值，避免误裁整段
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

    # 补丁 2：去除 Genie 硬编码的前置「。」（显著减少句首气声/停顿，可设 GENIE_LEADING_PERIOD=1 恢复）
    # 同时捕获前端打断触发 stop_event 时 t2s_cpu 返回 None 导致的 TypeError
    from genie_tts.Core.Inference import GENIE
    from genie_tts.GetPhonesAndBert import get_phones_and_bert

    original_tts = GENIE.tts

    def _leading_period_enabled() -> bool:
        return os.environ.get("GENIE_LEADING_PERIOD", "0").strip().lower() not in ("0", "false", "no", "off", "")

    def _safe_genie_tts(self, *args, **kwargs):
        try:
            if not _leading_period_enabled():
                # 绑定参数兼容位置/关键字调用，跳过原实现中的 text = '。' + text
                text = kwargs.get("text") if "text" in kwargs else args[0]
                prompt_audio = kwargs.get("prompt_audio") if "prompt_audio" in kwargs else args[1]
                encoder = kwargs.get("encoder") if "encoder" in kwargs else args[2]
                first_stage_decoder = kwargs.get("first_stage_decoder") if "first_stage_decoder" in kwargs else args[3]
                stage_decoder = kwargs.get("stage_decoder") if "stage_decoder" in kwargs else args[4]
                vocoder = kwargs.get("vocoder") if "vocoder" in kwargs else args[5]
                prompt_encoder = kwargs.get("prompt_encoder") if "prompt_encoder" in kwargs else args[6]
                language = kwargs.get("language") if "language" in kwargs else (args[7] if len(args) > 7 else "japanese")

                text_seq, text_bert = get_phones_and_bert(text, language=language)
                semantic_tokens = self.t2s_cpu(
                    ref_seq=prompt_audio.phonemes_seq,
                    ref_bert=prompt_audio.text_bert,
                    text_seq=text_seq,
                    text_bert=text_bert,
                    ssl_content=prompt_audio.ssl_content,
                    encoder=encoder,
                    first_stage_decoder=first_stage_decoder,
                    stage_decoder=stage_decoder,
                )
                if semantic_tokens is None:
                    return None
                eos_indices = np.where(semantic_tokens >= 1024)
                if len(eos_indices[0]) > 0:
                    first_eos_index = eos_indices[-1][0]
                    semantic_tokens = semantic_tokens[..., :first_eos_index]

                if prompt_encoder is None:
                    return vocoder.run(None, {
                        "text_seq": text_seq,
                        "pred_semantic": semantic_tokens,
                        "ref_audio": prompt_audio.audio_32k,
                    })[0]
                prompt_audio.update_global_emb(prompt_encoder=prompt_encoder)
                return vocoder.run(None, {
                    "text_seq": text_seq,
                    "pred_semantic": semantic_tokens,
                    "ge": prompt_audio.global_emb,
                    "ge_advanced": prompt_audio.global_emb_advanced,
                })[0]

            return original_tts(self, *args, **kwargs)
        except TypeError:
            if self.stop_event.is_set():
                return None
            raise

    GENIE.tts = _safe_genie_tts

    # 补丁 3：ONNX SessionOptions 线程收敛 + Hybrid DML/CPU 路由
    # 实测在 Windows DirectML 上，并行重算子（first_dec / VITS）DML 比 CPU 快 6~11 倍，
    # 而高频串行自回归（t2s_stage_decoder）CPU intra=4 比 DML 快 2.25 倍；混合路由可将长句总耗时砍半。
    import onnxruntime as ort
    import genie_tts.ModelManager as mm_mod

    orig_load_fp16 = mm_mod.load_session_with_fp16_conversion
    orig_ort_session = mm_mod.InferenceSession

    def _make_cpu_session_options() -> ort.SessionOptions:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = recommended_cpu_intra_threads()
        opts.inter_op_num_threads = 1
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        return opts

    def _hybrid_enabled() -> bool:
        return os.environ.get("GENIE_HYBRID_DML", "1").strip().lower() not in ("0", "false", "no", "off")

    def _patched_load_fp16(onnx_path, fp16_bin_path, providers, sess_options=None):
        name_lower = os.path.basename(str(onnx_path)).lower()
        target_providers = list(providers) if providers else ["CPUExecutionProvider"]
        opts = sess_options
        if (
            _hybrid_enabled()
            and "t2s_stage_decoder" in name_lower
            and target_providers
            and target_providers[0] == "DmlExecutionProvider"
        ):
            target_providers = ["CPUExecutionProvider"]
            if opts is None:
                opts = _make_cpu_session_options()
            else:
                if opts.intra_op_num_threads <= 0:
                    opts.intra_op_num_threads = recommended_cpu_intra_threads()
                opts.inter_op_num_threads = 1
            print(
                f"[genie_onnx] Hybrid 路由: {os.path.basename(str(onnx_path))} -> CPU "
                f"(intra={opts.intra_op_num_threads}, inter=1)"
            )
        elif target_providers == ["CPUExecutionProvider"]:
            if opts is None:
                opts = _make_cpu_session_options()
            elif opts.intra_op_num_threads <= 0:
                opts.intra_op_num_threads = recommended_cpu_intra_threads()
                opts.inter_op_num_threads = 1
        return orig_load_fp16(onnx_path, fp16_bin_path, target_providers, sess_options=opts)

    def _patched_ort_session(path_or_bytes, *args, **kwargs):
        providers = kwargs.get("providers")
        if providers == ["CPUExecutionProvider"] and kwargs.get("sess_options") is None:
            kwargs["sess_options"] = _make_cpu_session_options()
        return orig_ort_session(path_or_bytes, *args, **kwargs)

    mm_mod.load_session_with_fp16_conversion = _patched_load_fp16
    mm_mod.InferenceSession = _patched_ort_session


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
        self._reference_audio_cls = None
        self._genie_context = None
        self._loaded_character: str = ""
        self._last_ref_key: tuple[str, str, str, str] | None = None
        # 记录已缓存参考音频的磁盘文件指纹 (mtime_ns, size)，文件被覆盖时自动失效重建
        self._ref_file_sigs: dict[str, tuple[int, int]] = {}
        self._providers: list[str] = ["CPUExecutionProvider"]

    @staticmethod
    def _file_sig(path_str: str) -> tuple[int, int] | None:
        try:
            st = Path(path_str).stat()
            return (int(st.st_mtime_ns), int(st.st_size))
        except OSError:
            return None

    def _invalidate_if_file_changed(self, resolved_ref: str) -> bool:
        """检测参考音频 wav 是否被磁盘替换；变化时清理 Genie 内部按路径缓存的旧特征。"""
        sig = self._file_sig(resolved_ref)
        prev = self._ref_file_sigs.get(resolved_ref)
        if prev is not None and sig != prev:
            if self._reference_audio_cls is not None:
                cache = getattr(self._reference_audio_cls, "_prompt_cache", None)
                if cache is not None and resolved_ref in cache:
                    try:
                        del cache[resolved_ref]
                    except Exception:
                        pass
            self._ref_file_sigs.pop(resolved_ref, None)
            if self._last_ref_key and self._last_ref_key[1] == resolved_ref:
                self._last_ref_key = None
            return True
        return False

    def _clear_reference_cache(self) -> None:
        if self._reference_audio_cls is not None and hasattr(self._reference_audio_cls, "clear_cache"):
            try:
                self._reference_audio_cls.clear_cache()
            except Exception:
                pass
        self._ref_file_sigs.clear()
        self._last_ref_key = None

    def _prepare_reference_sync(self, voice_id: str, ref_path: str, prompt_text: str, ref_lang: str) -> None:
        """设置并预提取参考音频的全部特征（含 V2ProPlus 的 global_emb），常驻 ReferenceAudio LRU。"""
        resolved = str(Path(ref_path).resolve())
        self._invalidate_if_file_changed(resolved)
        ref_key = (voice_id, resolved, prompt_text, ref_lang)
        if self._last_ref_key != ref_key:
            self._genie.set_reference_audio(
                character_name=voice_id,
                audio_path=resolved,
                audio_text=prompt_text,
                language=ref_lang,
            )
            self._last_ref_key = ref_key

        # 主动计算并常驻 V2ProPlus prompt_encoder 特征，避免首次聊到该情绪时临时提取卡顿
        gsv_model = self._model_manager.get(voice_id) if self._model_manager is not None else None
        prompt_encoder = getattr(gsv_model, "prompt_encoder", None) if gsv_model is not None else None
        cur_prompt = getattr(self._genie_context, "current_prompt_audio", None) if self._genie_context is not None else None
        if prompt_encoder is not None and cur_prompt is not None and hasattr(cur_prompt, "update_global_emb"):
            cur_prompt.update_global_emb(prompt_encoder=prompt_encoder)

        sig = self._file_sig(resolved)
        if sig is not None:
            self._ref_file_sigs[resolved] = sig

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
        from genie_tts.Audio.ReferenceAudio import ReferenceAudio
        from genie_tts.Core.Inference import tts_client
        from genie_tts.Core.TTSPlayer import tts_player
        from genie_tts.ModelManager import model_manager
        from genie_tts.Utils.Shared import context as genie_context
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
        self._reference_audio_cls = ReferenceAudio
        self._genie_context = genie_context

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
            # 切换音色包后 prompt_encoder 权重已变，必须清空旧音色的 ReferenceAudio 特征缓存
            self._clear_reference_cache()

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
            await asyncio.to_thread(
                self._prepare_reference_sync,
                voice.id,
                ref_path,
                prompt_text,
                voice.language,
            )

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

    def _prewarm_references_sync(self, voice: VoicePack) -> int:
        if self._genie is None or self._loaded_character != voice.id:
            return 0
        count = 0
        seen: set[str] = set()
        for em_key, entry in (voice.ref_audio or {}).items():
            raw_path = str((entry or {}).get("path") or "").strip()
            prompt_text = str((entry or {}).get("prompt_text") or "").strip()
            if not raw_path or not prompt_text:
                continue
            p = Path(raw_path).expanduser()
            if not p.is_file():
                continue
            resolved = str(p.resolve())
            if resolved in seen:
                continue
            seen.add(resolved)

            self._invalidate_if_file_changed(resolved)
            if resolved in self._ref_file_sigs:
                continue
            try:
                self._prepare_reference_sync(voice.id, resolved, prompt_text, voice.language)
                count += 1
                print(f"[genie_onnx] 参考情绪特征已常驻: {voice.id}/{em_key} ({p.name})")
            except IndexError:
                print(f"[genie_onnx] 参考情绪 {em_key} 触发声调 Bug，已跳过预热")
            except Exception as exc:  # noqa: BLE001
                print(f"[genie_onnx] 参考情绪 {em_key} 预热跳过: {exc}")
        return count

    async def prewarm_references(self, voice: VoicePack | None = None) -> int:
        target = voice or self.active_voice
        if target is None or not target.has_onnx:
            return 0
        return await asyncio.to_thread(self._prewarm_references_sync, target)

    async def switch_voice(self, voice: VoicePack) -> None:
        await asyncio.to_thread(self._load_voice_sync, voice)

    async def shutdown(self) -> None:
        if self._genie is not None:
            try:
                self._genie.stop()
            except Exception:
                pass

    def abort_current(self) -> None:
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
        resolved_ref = str(Path(ref_path).resolve())
        self._invalidate_if_file_changed(resolved_ref)
        ref_key = (voice.id, resolved_ref, prompt_text, ref_lang)
        if self._last_ref_key != ref_key or resolved_ref not in self._ref_file_sigs:
            try:
                await asyncio.to_thread(
                    self._prepare_reference_sync,
                    voice.id,
                    resolved_ref,
                    prompt_text,
                    ref_lang,
                )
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
        info["hybrid_dml_cpu"] = (
            bool(self._providers)
            and self._providers[0] == "DmlExecutionProvider"
            and os.environ.get("GENIE_HYBRID_DML", "1").strip().lower() not in ("0", "false", "no", "off")
        )
        info["cpu_intra_threads"] = recommended_cpu_intra_threads()
        info["loaded_character"] = self._loaded_character
        info["cached_ref_audios"] = len(self._ref_file_sigs)
        return info
