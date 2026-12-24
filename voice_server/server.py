#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""SirenPet 统一语音网关（监听 9880）。

接口：
  GET  /health                          健康检查与当前引擎/音色状态
  GET  /voices                          扫描 voices/ 目录，返回全部可用音色包
  POST /voice/switch   {"voice":"..."}  不重启热切换音色包
  POST /provider/switch {"provider":..} 不重启热切换 TTS 引擎（genie_onnx / gpt_sovits / edge_tts / openai_tts）
  POST /tts            {text, ...}      统一流式 16-bit PCM WAV 语音合成
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

# 确保无论从哪个目录启动都能导入 voice_server 下模块
if getattr(sys, "frozen", False):
    HERE = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    EXE_DIR = Path(sys.executable).resolve().parent
    REPO_ROOT = EXE_DIR.parent.parent if EXE_DIR.name == "siren_voice_server" else EXE_DIR.parent
else:
    HERE = Path(__file__).resolve().parent
    EXE_DIR = None
    REPO_ROOT = HERE.parent

if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import uvicorn
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse

from hardware_probe import probe_system
from providers.base import BaseTTSProvider, TTSRequest
from providers.edge_tts_provider import EdgeTTSProvider
from providers.genie_onnx import GenieOnnxProvider
from providers.gpt_sovits import GptSovitsProvider
from providers.openai_tts import OpenAITTSProvider
from tts_cache import (
    TTSDiskCache,
    build_cache_key,
    collect_fixed_phrases,
    resolve_cache_dir,
)
from voice_registry import VoicePack, VoiceRegistry, default_voice_roots

HOST = os.environ.get("GENIE_TTS_HOST", "127.0.0.1")
PORT = int(os.environ.get("GENIE_TTS_PORT", "9880"))
SUPPORTED_PROVIDERS = ("genie_onnx", "gpt_sovits", "edge_tts", "openai_tts")

# Windows 控制台容错
for _stream in (sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True, write_through=True)
        except Exception:
            pass

# --- 父进程看门狗 -----------------------------------------------------------
_PARENT_PID = int(os.environ.get("SIREN_PARENT_PID", "0") or 0)


def _is_pid_alive(pid: int) -> bool:
    if os.name == "nt":
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return kernel32.GetLastError() == 5
        try:
            code = ctypes.c_ulong()
            ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
            return (not ok) or code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _watch_parent(pid: int) -> None:
    while True:
        time.sleep(2)
        if not _is_pid_alive(pid):
            print("[voice_server] 父进程已退出，关闭语音网关")
            os._exit(0)


if _PARENT_PID:
    print(f"[voice_server] 父进程看门狗已启动 pid={_PARENT_PID}")
    threading.Thread(target=_watch_parent, args=(_PARENT_PID,), daemon=True).start()


def _resolve_config_path() -> Path:
    env_cfg = os.environ.get("SIREN_CONFIG_PATH", "").strip()
    if env_cfg:
        return Path(env_cfg).expanduser().resolve()
    primary = REPO_ROOT / "config" / "config.json"
    if primary.is_file():
        return primary
    return REPO_ROOT / "config" / "config.example.json"


def load_config() -> dict[str, Any]:
    cfg_path = _resolve_config_path()
    try:
        config = json.loads(cfg_path.read_text(encoding="utf-8")) or {}
        dialogues = cfg_path.with_name("dialogues.json")
        if dialogues.is_file():
            try:
                custom = json.loads(dialogues.read_text(encoding="utf-8"))
                if isinstance(custom, dict):
                    config["dialogues"] = custom
            except (OSError, ValueError) as exc:
                print(f"[voice_server] 读取自定义台词失败: {exc}")
        return config
    except (OSError, ValueError) as exc:
        print(f"[voice_server] 读取配置失败({cfg_path}): {exc}")
        return {}


def is_allowed_origin(origin: str) -> bool:
    if not origin or origin == "null":
        return True
    lower = origin.lower()
    return (
        lower.startswith("pet://")
        or lower.startswith("http://127.0.0.1")
        or lower.startswith("http://localhost")
    )


class VoiceGateway:
    """管理当前激活的 TTS Provider 与外置音色包，所有切换与合成操作通过单锁串行化。"""

    def __init__(self, repo_root: Path):
        self.repo_root = repo_root
        self.lock = asyncio.Lock()
        self.config = load_config()
        self.registry = VoiceRegistry(default_voice_roots(repo_root))
        self.provider: BaseTTSProvider | None = None
        self.provider_name: str = ""
        self.provider_ready: bool = False
        self.provider_error: str = ""
        self.active_voice_id: str = ""
        self.pending_live_requests: int = 0
        self._prewarm_active: bool = False
        self._prewarm_task: asyncio.Task[None] | None = None
        self._fixed_phrase_texts: set[str] = set()
        self.hardware: dict[str, Any] = {}
        self.cache = self._init_cache(self.config)
        self._refresh_fixed_phrase_index()

    def _init_cache(self, config: dict[str, Any]) -> TTSDiskCache:
        tts_cfg = config.get("tts") or {}
        enabled = tts_cfg.get("cache_enabled", True) is not False
        max_entries = int(tts_cfg.get("cache_max_entries") or 64)
        if not tts_cfg.get("cache_max_entries"):
            # 给自定义台词留出额外空间，避免重启预热时循环淘汰。
            max_entries += sum(len(rows) for rows in config.get("dialogues", {}).values() if isinstance(rows, list))
        cache_dir = resolve_cache_dir(self.repo_root, _resolve_config_path())
        return TTSDiskCache(cache_dir=cache_dir, max_entries=max_entries, enabled=enabled)

    def _refresh_fixed_phrase_index(self) -> None:
        phrases = collect_fixed_phrases(self.config)
        self._fixed_phrase_texts = {text for text, _ in phrases}

    def is_cacheable(self, req: TTSRequest) -> bool:
        if not self.cache.enabled:
            return False
        if req.cache:
            return True
        return req.text.strip() in self._fixed_phrase_texts

    def resolve_effective_ref(
        self,
        voice_pack: VoicePack | None,
        emotion: str = "",
        raw_ref: str = "",
        raw_prompt: str = "",
    ) -> tuple[str, str]:
        """统一解析最终生效的 (ref_audio_abs_path, prompt_text)，确保预热与实时请求命中同一缓存键。"""
        ref_path = str(raw_ref or "").strip()
        prompt_text = str(raw_prompt or "").strip()
        if ref_path:
            p = Path(ref_path).expanduser()
            ref_path = str(p.resolve() if p.is_absolute() else (self.repo_root / p).resolve())
            if Path(ref_path).is_file():
                if not prompt_text and voice_pack is not None:
                    _, fallback_prompt = voice_pack.resolve_ref(emotion)
                    prompt_text = fallback_prompt
                return ref_path, prompt_text

        emotion_cfg = self.config.get("emotion") or {}
        default_em = str(emotion_cfg.get("default") or "").strip()
        em_key = emotion or default_em

        # 优先使用音色包自身映射（热切音色后最权威）
        if voice_pack is not None:
            vp_ref, vp_prompt = voice_pack.resolve_ref(em_key)
            if vp_ref:
                return vp_ref, (prompt_text or vp_prompt)

        # 回退到 config.json 的 emotion.ref_audio
        ref_map = emotion_cfg.get("ref_audio") or {}
        if isinstance(ref_map, dict) and em_key in ref_map and isinstance(ref_map[em_key], dict):
            cfg_ref = str(ref_map[em_key].get("path") or "").strip()
            cfg_prompt = str(ref_map[em_key].get("prompt_text") or "").strip()
            if cfg_ref:
                p = Path(cfg_ref).expanduser()
                resolved = str(p.resolve() if p.is_absolute() else (self.repo_root / p).resolve())
                if Path(resolved).is_file():
                    return resolved, (prompt_text or cfg_prompt)
        return "", prompt_text

    def cache_key_for(self, req: TTSRequest) -> str:
        voice_pack = req.voice or self.registry.get(self.active_voice_id)
        voice_id = voice_pack.id if voice_pack else self.active_voice_id
        ref_path, prompt_text = self.resolve_effective_ref(
            voice_pack, req.emotion, req.ref_audio_path, req.prompt_text
        )
        return build_cache_key(
            provider_name=self.provider_name,
            voice_id=voice_id,
            voice_pack=voice_pack,
            text=req.text,
            text_lang=req.text_lang,
            emotion=req.emotion,
            ref_audio_path=ref_path,
            prompt_text=prompt_text,
            prompt_lang=req.prompt_lang or (voice_pack.language if voice_pack else "zh"),
            config=self.config,
        )

    def _cancel_prewarm(self) -> None:
        task = self._prewarm_task
        if task is not None and not task.done():
            task.cancel()
        self._prewarm_task = None

    def schedule_idle_prewarm(self, delay_sec: float = 1.5) -> None:
        """在启动/切音色就绪后，趁后台空闲异步预生成固定话术缓存，不阻塞启动页与实时对话。"""
        self._cancel_prewarm()
        if not self.cache.enabled or not self.provider_ready or self.provider is None:
            return
        # 云端按量计费引擎不主动后台预生成，避免白花额度（但首次播报时仍会自然缓存）
        if self.provider_name == "openai_tts":
            return
        self._prewarm_task = asyncio.create_task(self._run_idle_prewarm(delay_sec))

    async def _run_idle_prewarm(self, delay_sec: float) -> None:
        try:
            await asyncio.sleep(delay_sec)
            self.config = load_config()
            self._refresh_fixed_phrase_index()
            phrases = collect_fixed_phrases(self.config)
            if not phrases:
                return

            tts_cfg = self.config.get("tts") or {}
            text_lang = str(tts_cfg.get("text_lang") or "zh").strip() or "zh"
            prompt_lang = str(tts_cfg.get("prompt_lang") or "zh").strip() or "zh"
            split_method = str(tts_cfg.get("text_split_method") or "cut5").strip() or "cut5"
            expected_provider = self.provider_name
            expected_voice = self.active_voice_id

            # 1. 优先预热当前音色的全部情绪参考音频特征，常驻内存（消除跨情绪切换卡顿）
            while self.pending_live_requests > 0:
                await asyncio.sleep(0.5)
            if (
                self.provider_ready
                and self.provider is not None
                and self.provider_name == expected_provider
                and self.active_voice_id == expected_voice
            ):
                voice_pack = self.registry.get(self.active_voice_id)
                async with self.lock:
                    if (
                        self.pending_live_requests == 0
                        and self.provider is not None
                        and self.provider_name == expected_provider
                        and self.active_voice_id == expected_voice
                    ):
                        await self.provider.prewarm_references(voice_pack)

            # 2. 预热固定话术 WAV 磁盘缓存（已命中则 0ms 跳过）
            for text, emotion in phrases:
                # 实时对话优先：只要有前台请求在排队，后台预热立即让路
                while self.pending_live_requests > 0:
                    await asyncio.sleep(0.5)

                if (
                    not self.provider_ready
                    or self.provider is None
                    or self.provider_name != expected_provider
                    or self.active_voice_id != expected_voice
                ):
                    return

                voice_pack = self.registry.get(self.active_voice_id)
                ref_path, prompt_text = self.resolve_effective_ref(voice_pack, emotion)
                req = TTSRequest(
                    text=text,
                    text_lang=text_lang,
                    ref_audio_path=ref_path,
                    prompt_text=prompt_text,
                    prompt_lang=prompt_lang,
                    text_split_method=split_method,
                    streaming_mode=1,
                    emotion=emotion,
                    voice=voice_pack,
                    cache=True,
                )
                key = self.cache_key_for(req)
                if self.cache.has(key):
                    continue

                t0 = time.perf_counter()
                buf = bytearray()
                aborted = False
                async with self.lock:
                    if (
                        self.pending_live_requests > 0
                        or self.provider is None
                        or self.provider_name != expected_provider
                        or self.active_voice_id != expected_voice
                    ):
                        continue
                    self._prewarm_active = True
                    try:
                        async for chunk in self.provider.synthesize_stream(req):
                            if self.pending_live_requests > 0:
                                aborted = True
                                self.provider.abort_current()
                                break
                            if chunk:
                                buf.extend(chunk)
                    finally:
                        self._prewarm_active = False
                if not aborted and self.cache.put(key, bytes(buf)):
                    cost_ms = int((time.perf_counter() - t0) * 1000)
                    print(f'[tts_cache] 后台预热已缓存: "{text[:18]}" ({cost_ms}ms)')
                await asyncio.sleep(0.1)
        except asyncio.CancelledError:
            return
        except Exception as exc:  # noqa: BLE001
            print(f"[tts_cache] 后台预热跳过: {exc}")

    def _create_provider(self, name: str, config: dict[str, Any]) -> BaseTTSProvider:
        if name == "genie_onnx":
            return GenieOnnxProvider(config, self.repo_root)
        if name == "gpt_sovits":
            return GptSovitsProvider(config, self.repo_root)
        if name == "edge_tts":
            return EdgeTTSProvider(config)
        if name == "openai_tts":
            return OpenAITTSProvider(config)
        raise ValueError(f"不支持的 TTS 引擎: {name}")

    async def startup(self) -> None:
        self.config = load_config()
        self.registry.refresh()
        gsv_dir = str(((self.config.get("tts") or {}).get("gpt_sovits") or {}).get("gsv_dir") or "").strip()
        self.hardware = await asyncio.to_thread(probe_system, self.repo_root, gsv_dir)
        gpu = self.hardware.get("gpu") or {}
        print(
            f"[voice_server] 硬件探测: cpu={self.hardware.get('cpu_logical')}核 "
            f"gpu={gpu.get('name') or '无N卡'} native_cuda_ready={self.hardware.get('native_cuda_ready')}"
        )
        tts_cfg = self.config.get("tts") or {}
        preferred_provider = (
            os.environ.get("SIREN_TTS_PROVIDER", "").strip()
            or str(tts_cfg.get("provider") or "genie_onnx").strip().lower()
        )
        if preferred_provider not in SUPPORTED_PROVIDERS:
            preferred_provider = "genie_onnx"

        preferred_voice = (
            os.environ.get("GENIE_CHARACTER", "").strip()
            or str(tts_cfg.get("voice") or "").strip()
        )
        self.active_voice_id = self.registry.default_voice_id(preferred_voice)
        await self._activate_provider(preferred_provider, raise_on_error=False)

    async def _activate_provider(self, name: str, raise_on_error: bool = True) -> None:
        if name not in SUPPORTED_PROVIDERS:
            raise ValueError(f"不支持的 TTS 引擎: {name}，可选: {', '.join(SUPPORTED_PROVIDERS)}")

        self._cancel_prewarm()
        old = self.provider
        if old is not None:
            try:
                await old.shutdown()
            except Exception:
                pass

        self.config = load_config()
        self.cache = self._init_cache(self.config)
        self._refresh_fixed_phrase_index()
        self.registry.refresh()
        voice_pack = self.registry.get(self.active_voice_id)
        provider = self._create_provider(name, self.config)
        self.provider = provider
        self.provider_name = name
        self.provider_error = ""
        self.provider_ready = False

        try:
            await provider.startup(voice_pack)
            self.provider_ready = True
            print(f"[voice_server] 引擎就绪 provider={name} voice={self.active_voice_id}")
            self.schedule_idle_prewarm()
        except Exception as exc:  # noqa: BLE001
            self.provider_error = str(exc)
            print(f"[voice_server] 引擎初始化未就绪 ({name}): {exc}")
            if raise_on_error:
                raise

    async def switch_provider(self, name: str) -> dict[str, Any]:
        async with self.lock:
            await self._activate_provider(name, raise_on_error=True)
            return self.health_dict()

    async def switch_voice(self, voice_id: str) -> dict[str, Any]:
        self._cancel_prewarm()
        async with self.lock:
            self.registry.refresh()
            pack = self.registry.get(voice_id)
            if pack is None:
                raise KeyError(f"找不到音色包: {voice_id}")
            if self.provider is None:
                raise RuntimeError("语音引擎尚未初始化")
            await self.provider.switch_voice(pack)
            self.active_voice_id = pack.id
            self.provider_ready = True
            self.provider_error = ""
            print(f"[voice_server] 已热切换音色 -> {pack.id} ({pack.name})")
            self.schedule_idle_prewarm()
            return {
                "ok": True,
                "voice": pack.id,
                "provider": self.provider_name,
                "pack": pack.to_public_dict(),
            }

    async def shutdown(self) -> None:
        self._cancel_prewarm()
        if self.provider is not None:
            await self.provider.shutdown()

    def health_dict(self) -> dict[str, Any]:
        info = self.provider.status_info() if self.provider else {}
        return {
            "ok": True,
            "provider": self.provider_name,
            "available_providers": list(SUPPORTED_PROVIDERS),
            "provider_ready": self.provider_ready,
            "provider_error": self.provider_error,
            "voice": self.active_voice_id,
            "character": self.active_voice_id or "siren",
            "sample_rate": info.get("sample_rate", 32000),
            "voices_count": len(self.registry.list_packs()),
            "cache": self.cache.stats(),
            "hardware": self.hardware,
            "details": info,
        }


gateway = VoiceGateway(REPO_ROOT)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await gateway.startup()
    print(f"[voice_server] 监听 http://{HOST}:{PORT}/tts")
    try:
        yield
    finally:
        await gateway.shutdown()


app = FastAPI(title="SirenPet Voice Gateway", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["pet://app", "http://127.0.0.1", "http://localhost"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type"],
)


@app.get("/health")
def health():
    return gateway.health_dict()


@app.get("/voices")
def list_voices():
    gateway.registry.refresh()
    return {
        "ok": True,
        "active": gateway.active_voice_id,
        "provider": gateway.provider_name,
        "voices": [pack.to_public_dict() for pack in gateway.registry.list_packs()],
    }


@app.post("/voice/switch")
async def switch_voice_endpoint(request: Request):
    if not is_allowed_origin(request.headers.get("origin", "")):
        return JSONResponse(status_code=403, content={"ok": False, "error": "origin not allowed"})
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"ok": False, "error": "invalid json"})

    voice_id = str((payload or {}).get("voice") or "").strip()
    if not voice_id:
        return JSONResponse(status_code=400, content={"ok": False, "error": "voice is required"})
    try:
        return JSONResponse(status_code=200, content=await gateway.switch_voice(voice_id))
    except KeyError as exc:
        return JSONResponse(status_code=404, content={"ok": False, "error": str(exc)})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=500, content={"ok": False, "error": str(exc)})


@app.post("/provider/switch")
async def switch_provider_endpoint(request: Request):
    if not is_allowed_origin(request.headers.get("origin", "")):
        return JSONResponse(status_code=403, content={"ok": False, "error": "origin not allowed"})
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"ok": False, "error": "invalid json"})

    provider_name = str((payload or {}).get("provider") or "").strip().lower()
    if provider_name not in SUPPORTED_PROVIDERS:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": f"provider must be one of {SUPPORTED_PROVIDERS}"},
        )
    try:
        return JSONResponse(status_code=200, content=await gateway.switch_provider(provider_name))
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=500, content={"ok": False, "error": str(exc)})


@app.post("/tts")
async def tts_endpoint(request: Request):
    if not is_allowed_origin(request.headers.get("origin", "")):
        return JSONResponse(status_code=403, content={"error": "origin not allowed"})
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"error": "invalid json"})

    text = str((payload or {}).get("text") or "").strip()
    if not text:
        return JSONResponse(status_code=400, content={"error": "text is required"})

    req_voice_id = str((payload or {}).get("voice") or "").strip() or gateway.active_voice_id
    voice_pack = gateway.registry.get(req_voice_id)

    raw_ref = str((payload or {}).get("ref_audio_path") or "").strip()
    if raw_ref:
        ref_p = Path(raw_ref).expanduser()
        if not ref_p.is_absolute():
            ref_p = (REPO_ROOT / ref_p).resolve()
        else:
            ref_p = ref_p.resolve()
        raw_ref = str(ref_p)

    tts_req = TTSRequest(
        text=text,
        text_lang=str((payload or {}).get("text_lang") or "zh").strip(),
        ref_audio_path=raw_ref,
        prompt_text=str((payload or {}).get("prompt_text") or "").strip(),
        prompt_lang=str((payload or {}).get("prompt_lang") or "zh").strip(),
        text_split_method=str((payload or {}).get("text_split_method") or "cut5").strip(),
        streaming_mode=int((payload or {}).get("streaming_mode", 1) or 1),
        emotion=str((payload or {}).get("emotion") or "").strip(),
        voice=voice_pack,
        cache=bool((payload or {}).get("cache", False)),
    )

    if gateway.provider is None:
        return JSONResponse(status_code=503, content={"error": "tts provider not initialized"})

    if payload.get("preset") and not raw_ref:
        tts_req.ref_audio_path, tts_req.prompt_text = gateway.resolve_effective_ref(
            voice_pack, tts_req.emotion, raw_prompt=tts_req.prompt_text
        )
    cache_group = str(payload.get("cache_group") or "dialogue")
    cacheable = gateway.is_cacheable(tts_req)
    cache_key = gateway.cache_key_for(tts_req) if cacheable else ""
    if cache_key:
        cached_wav = gateway.cache.get(cache_key, cache_group)
        if cached_wav is not None:
            print(f'[tts_cache] 命中缓存: "{text[:18]}" ({len(cached_wav)} bytes)')
            return StreamingResponse(
                iter([cached_wav]),
                media_type="audio/wav",
                headers={"Cache-Control": "no-store", "X-TTS-Cache": "HIT"},
            )

    # 短预设等整句写盘后再返回，避免预热和试听重复合成同一 WAV。
    if cache_key and payload.get("preset"):
        async with gateway.lock:
            if gateway.provider is None or gateway.active_voice_id != req_voice_id or gateway.cache_key_for(tts_req) != cache_key:
                return JSONResponse(status_code=409, content={"error": "voice changed"})
            wav = gateway.cache.get(cache_key, cache_group)
            status = "HIT"
            if wav is None:
                buf = bytearray()
                async for chunk in gateway.provider.synthesize_stream(tts_req):
                    if chunk:
                        buf.extend(chunk)
                if not gateway.cache.put(cache_key, bytes(buf), cache_group):
                    return JSONResponse(status_code=500, content={"error": "WAV cache write failed"})
                wav = gateway.cache.get(cache_key, cache_group)
                status = "MISS"
            if not wav:
                return JSONResponse(status_code=500, content={"error": "WAV cache read failed"})
            return Response(wav, media_type="audio/wav",
                            headers={"Cache-Control": "no-store", "X-TTS-Cache": status})

    async def _stream():
        gateway.pending_live_requests += 1
        # 前台实时对话优先：若后台预热正占锁合成，立即打断让路
        if gateway._prewarm_active and gateway.provider is not None:
            gateway.provider.abort_current()
        collected = bytearray() if cache_key else None
        completed = False
        try:
            async with gateway.lock:
                assert gateway.provider is not None
                async for chunk in gateway.provider.synthesize_stream(tts_req):
                    if chunk:
                        if collected is not None:
                            collected.extend(chunk)
                        yield chunk
                completed = True
        finally:
            gateway.pending_live_requests = max(0, gateway.pending_live_requests - 1)
            if completed and cache_key and collected:
                gateway.cache.put(cache_key, bytes(collected), cache_group)

    return StreamingResponse(
        _stream(),
        media_type="audio/wav",
        headers={"Cache-Control": "no-store", "X-TTS-Cache": "MISS" if cache_key else "BYPASS"},
    )


if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT, workers=1)
