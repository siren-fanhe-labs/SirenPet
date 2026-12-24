#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""原生 GPT-SoVITS（api_v2.py / 内置 native_cuda_server.py）后端：

1. 自动扫描本机 NVIDIA 显卡与兼容的 GPT-SoVITS 环境（RTX 50xx 匹配 cu128；3060/4060/2060 优先 cu128 兼容 cu118）；
2. 若上游端口已手动启动（如用户自启 api_v2.py），直接复用代理；
3. 若未启动且本机具备兼容 N 卡 + GPT-SoVITS 运行时 + 音色包 native 权重，则自动拉起
   native_cuda_server.py（CUDA Graph + 后台线程异步流水线流式推理，首包 ~143ms，RTF ~0.15）；
4. 切走或关闭时自动回收子进程释放显存。
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import time
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import urlparse

import httpx

from hardware_probe import probe_system
from providers.base import BaseTTSProvider, TTSRequest
from voice_registry import VoicePack


class GptSovitsProvider(BaseTTSProvider):
    name = "gpt_sovits"
    sample_rate = 32000

    def __init__(self, config: dict[str, Any], repo_root: Path | None = None):
        super().__init__(config)
        self.repo_root = (repo_root or Path(__file__).resolve().parents[2]).resolve()
        gsv_cfg = (config.get("tts") or {}).get("gpt_sovits") or {}
        self.upstream_url = str(gsv_cfg.get("upstream_url") or "http://127.0.0.1:9881/tts").strip()
        self.explicit_gsv_dir = str(gsv_cfg.get("gsv_dir") or "").strip()
        self.auto_launch = gsv_cfg.get("auto_launch", True) is not False
        self.stream_interval = int(gsv_cfg.get("stream_interval") or 0)

        parsed = urlparse(self.upstream_url)
        self.upstream_host = parsed.hostname or "127.0.0.1"
        self.upstream_port = parsed.port or 9881
        self.upstream_origin = f"{parsed.scheme}://{parsed.netloc}"
        # 本地回环地址绝不走 Windows 系统代理（否则开代理时会返回 502 Bad Gateway）
        is_local = self.upstream_host.lower() in ("127.0.0.1", "localhost", "::1")
        self._client = httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=5.0), trust_env=not is_local)
        self._proc: subprocess.Popen[Any] | None = None
        self._hardware: dict[str, Any] = {}
        self._upstream_health: dict[str, Any] = {}

    async def _check_upstream_alive(self) -> bool:
        try:
            r = await self._client.get(f"{self.upstream_origin}/health", timeout=1.5)
            if r.status_code == 200:
                data = r.json()
                if isinstance(data, dict):
                    self._upstream_health = data
                return True
        except Exception:
            pass
        # 兼容原生 api_v2.py（没有 /health，但端口已监听会返回 404/405）
        try:
            r = await self._client.get(self.upstream_origin, timeout=1.0)
            return r.status_code < 500
        except Exception:
            return False

    def _kill_managed_proc(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None or proc.poll() is not None:
            return
        if os.name == "nt":
            try:
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=3,
                    check=False,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                return
            except Exception:
                pass
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    async def _ensure_managed_server(self, voice: VoicePack | None) -> None:
        self._hardware = await asyncio.to_thread(probe_system, self.repo_root, self.explicit_gsv_dir)
        if await self._check_upstream_alive():
            print(f"[gpt_sovits] 检测到已运行的上游服务: {self.upstream_origin}")
            return

        if not self.auto_launch:
            raise RuntimeError(f"上游 GPT-SoVITS 未运行 ({self.upstream_origin}) 且已关闭 auto_launch")

        is_local = self.upstream_host.lower() in ("127.0.0.1", "localhost", "::1")
        if not is_local:
            raise RuntimeError(f"远端上游地址不可达: {self.upstream_origin}")

        gpu = self._hardware.get("gpu") or {}
        if not self._hardware.get("native_cuda_ready"):
            reason = gpu.get("reason") or "未找到兼容本机显卡的本地 GPT-SoVITS 运行时"
            raise RuntimeError(f"无法自动启动原生 CUDA 加速服务: {reason}")

        if voice is None or not voice.has_native:
            raise RuntimeError(
                f"当前音色包 ({voice.id if voice else 'none'}) 缺少 native/*.ckpt 与 *.pth 权重，无法启动原生 CUDA 服务"
            )

        script_candidates = [
            Path(__file__).resolve().parent.parent / "native_cuda_server.py",
            self.repo_root / "voice_server" / "native_cuda_server.py",
        ]
        meipass = getattr(__import__("sys"), "_MEIPASS", None)
        if meipass:
            script_candidates.insert(0, Path(meipass) / "native_cuda_server.py")
        server_script = next((p for p in script_candidates if p.is_file()), None)
        if server_script is None:
            raise RuntimeError(f"缺少原生流式服务脚本: {script_candidates[0]}")

        ref_path, prompt_text = voice.resolve_ref()
        interval = self.stream_interval or int(gpu.get("recommended_stream_interval") or 16)
        cmd = [
            self._hardware["gsv_python"],
            "-B",
            "-u",
            str(server_script),
            "--gsv-dir",
            self._hardware["gsv_dir"],
            "--gpt",
            str(voice.native_ckpt),
            "--sovits",
            str(voice.native_pth),
            "--host",
            self.upstream_host,
            "--port",
            str(self.upstream_port),
            "--stream-interval",
            str(interval),
        ]
        if ref_path:
            cmd += ["--ref-audio", ref_path]
        if prompt_text:
            cmd += ["--prompt-text", prompt_text]

        env = dict(os.environ)
        env["SIREN_PARENT_PID"] = str(os.getpid())
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUNBUFFERED"] = "1"

        print(
            f"[gpt_sovits] 自动启动原生 CUDA 流式加速后端: gpu={gpu.get('name')} "
            f"sm={gpu.get('compute_cap')} iv={interval} port={self.upstream_port}"
        )
        self._proc = subprocess.Popen(
            cmd,
            cwd=self._hardware["gsv_dir"],
            env=env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )

        deadline = time.monotonic() + 180.0
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                code = self._proc.returncode
                self._proc = None
                raise RuntimeError(f"原生 CUDA 加速后端启动后提前退出 (code={code})")
            if await self._check_upstream_alive():
                print(
                    f"[gpt_sovits] 原生 CUDA 加速后端已就绪: "
                    f"accel={self._upstream_health.get('accel_backend', 'unknown')} "
                    f"iv={self._upstream_health.get('stream_interval', interval)}"
                )
                return
            await asyncio.sleep(0.5)

        self._kill_managed_proc()
        raise RuntimeError("等待原生 CUDA 加速后端就绪超时")

    async def startup(self, voice: VoicePack | None = None) -> None:
        self.active_voice = voice
        await self._ensure_managed_server(voice)
        if voice and voice.has_native and self._proc is None:
            # 复用外部上游时尝试同步权重
            await self.switch_voice(voice)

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
            print(f"[gpt_sovits] 切换上游权重失败（请确认原生服务已启动）: {exc}")

    async def shutdown(self) -> None:
        await self._client.aclose()
        self._kill_managed_proc()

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
        info["managed_native_cuda"] = self._proc is not None and self._proc.poll() is None
        if self._upstream_health:
            info["upstream"] = self._upstream_health
        if self._hardware:
            info["hardware"] = self._hardware
        return info
