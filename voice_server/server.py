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
from fastapi.responses import JSONResponse, StreamingResponse

from providers.base import BaseTTSProvider, TTSRequest
from providers.edge_tts_provider import EdgeTTSProvider
from providers.genie_onnx import GenieOnnxProvider
from providers.gpt_sovits import GptSovitsProvider
from providers.openai_tts import OpenAITTSProvider
from voice_registry import VoiceRegistry, default_voice_roots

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
        return json.loads(cfg_path.read_text(encoding="utf-8")) or {}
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

    def _create_provider(self, name: str, config: dict[str, Any]) -> BaseTTSProvider:
        if name == "genie_onnx":
            return GenieOnnxProvider(config, self.repo_root)
        if name == "gpt_sovits":
            return GptSovitsProvider(config)
        if name == "edge_tts":
            return EdgeTTSProvider(config)
        if name == "openai_tts":
            return OpenAITTSProvider(config)
        raise ValueError(f"不支持的 TTS 引擎: {name}")

    async def startup(self) -> None:
        self.config = load_config()
        self.registry.refresh()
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

        old = self.provider
        if old is not None:
            try:
                await old.shutdown()
            except Exception:
                pass

        self.config = load_config()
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
            return {
                "ok": True,
                "voice": pack.id,
                "provider": self.provider_name,
                "pack": pack.to_public_dict(),
            }

    async def shutdown(self) -> None:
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
    )

    if gateway.provider is None:
        return JSONResponse(status_code=503, content={"error": "tts provider not initialized"})

    async def _stream():
        async with gateway.lock:
            assert gateway.provider is not None
            async for chunk in gateway.provider.synthesize_stream(tts_req):
                if chunk:
                    yield chunk

    return StreamingResponse(
        _stream(),
        media_type="audio/wav",
        headers={"Cache-Control": "no-store"},
    )


if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT, workers=1)
