#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""SirenPet 原生 CUDA 极速流式语音后端（兼容 GPT-SoVITS api_v2 协议，监听 9881）。

核心加速：
  1. 自动按显卡分级（RTX 50xx / 40xx / 3060 等 Ampere / 20xx Turing / GTX 16xx）选择
     FP16/FP32、FlashAttention + CUDA Graph 或 Static CUDA Graph、最优 stream_interval；
  2. 流式分支直接接入 T2SEngine.stream_generate（CUDA Graph + 独立后台线程），
     与主线程 VITS decode_streaming 形成真正异步流水线（RTX 5060 实测首包 ~143ms，RTF ~0.15）；
  3. 按参考音频磁盘指纹缓存 sv_emb / ge / ge512，消除逐包重复计算；
  4. 去除每句末尾的强制 gc.collect + empty_cache 停顿。
"""

from __future__ import annotations

import argparse
import asyncio
import math
import os
import re
import struct
import sys
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

# Windows 控制台容错
for _s in (sys.stdout, sys.stderr):
    if _s is not None and hasattr(_s, "reconfigure"):
        try:
            _s.reconfigure(encoding="utf-8", errors="replace", line_buffering=True, write_through=True)
        except Exception:
            pass


def _parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="SirenPet Native CUDA Streaming TTS Server")
    p.add_argument("--gsv-dir", required=True, help="本地 GPT-SoVITS 根目录")
    p.add_argument("--gpt", required=True, help="GPT .ckpt 权重路径")
    p.add_argument("--sovits", required=True, help="SoVITS .pth 权重路径")
    p.add_argument("--version", default="v2ProPlus", help="模型版本（默认 v2ProPlus）")
    p.add_argument("--ref-audio", default="", help="预热参考音频路径")
    p.add_argument("--prompt-text", default="", help="预热参考文本")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=9881)
    p.add_argument("--stream-interval", type=int, default=0, help="0=按显卡自动选择(16/24)")
    p.add_argument("--overlap-length", type=int, default=2)
    return p.parse_args()


ARGS = _parse_args()

# --- 父进程看门狗 -----------------------------------------------------------
_PARENT_PID = int(os.environ.get("SIREN_PARENT_PID", "0") or 0)


def _is_pid_alive(pid: int) -> bool:
    if os.name == "nt":
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not h:
            return k32.GetLastError() == 5
        try:
            code = ctypes.c_ulong()
            ok = k32.GetExitCodeProcess(h, ctypes.byref(code))
            return (not ok) or code.value == STILL_ACTIVE
        finally:
            k32.CloseHandle(h)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


if _PARENT_PID:
    def _watch():
        while True:
            time.sleep(2)
            if not _is_pid_alive(_PARENT_PID):
                print("[native_cuda] 父进程已退出，自动关闭")
                os._exit(0)

    threading.Thread(target=_watch, daemon=True).start()


# --- 切换工作目录并注入 GPT-SoVITS 搜索路径 ----------------------------------
GSV_DIR = Path(ARGS.gsv_dir).resolve()
os.chdir(GSV_DIR)
sys.path[:0] = [str(GSV_DIR), str(GSV_DIR / "GPT_SoVITS")]
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
_runtime_bin = GSV_DIR / "runtime"
if _runtime_bin.is_dir():
    os.environ["PATH"] = str(_runtime_bin) + os.pathsep + os.environ.get("PATH", "")

import numpy as np
import torch
import uvicorn
from fastapi import FastAPI, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse

from GPT_SoVITS.TTS_infer_pack.TTS import TTS, TTS_Config
from module import commons
from tools.acceleration import create_acceleration

try:
    from GPT_SoVITS.Accel.PyTorch.AR.structs import T2SRequest
except Exception:
    T2SRequest = None


def make_wav_header(sample_rate: int = 32000, channels: int = 1, bits: int = 16, data_size: int = 0xFFFFFFFF) -> bytes:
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


def _file_sig(path_str: str) -> tuple[int, int] | None:
    try:
        st = Path(path_str).stat()
        return (int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return None


def detect_torch_gpu_profile() -> dict[str, Any]:
    if not torch.cuda.is_available():
        raise RuntimeError("当前 PyTorch 环境未检测到可用 CUDA GPU")
    props = torch.cuda.get_device_properties(0)
    name = props.name
    cc_major, cc_minor = props.major, props.minor
    vram_mb = int(props.total_memory // (1024 * 1024))
    is_gtx16 = bool(re.search(r"GTX\s*16\d{2}", name, re.I))
    is_half = not is_gtx16
    # RTX 40xx/50xx (SM >= 8.9) 且显存 >= 5.5GB 用 iv=16 压低首包；
    # RTX 30xx Ampere (SM 8.0/8.6 如 3060/3060Ti) 及更早卡用 iv=24 减少 VITS 解码抢占，避免游戏+直播下说话一顿一顿
    cc_val = cc_major + cc_minor / 10.0
    if ARGS.stream_interval > 0:
        interval = max(8, min(64, ARGS.stream_interval))
    elif cc_val >= 8.9 and vram_mb >= 5500:
        interval = 16
    else:
        interval = 24
    return {
        "name": name,
        "compute_cap": float(f"{cc_major}.{cc_minor}"),
        "vram_mb": vram_mb,
        "is_half": is_half,
        "stream_interval": interval,
        "torch_version": torch.__version__,
    }


class NativeCudaEngine:
    """封装原生 GPT-SoVITS V2ProPlus + CUDA Graph 异步流水线流式推理。"""

    def __init__(self) -> None:
        self.gpu = detect_torch_gpu_profile()
        self.lock = threading.Lock()
        self.engine: TTS | None = None
        self.gpt_path = str(Path(ARGS.gpt).resolve())
        self.sovits_path = str(Path(ARGS.sovits).resolve())
        self.version = ARGS.version
        self.stream_interval: int = int(self.gpu["stream_interval"])
        self.overlap_length: int = max(1, int(ARGS.overlap_length))
        self.accel_ready: bool = False
        self.accel_backend: str = ""
        self._ge_cache: dict[str, tuple[tuple[int, int] | None, torch.Tensor, torch.Tensor]] = {}
        self._req_count: int = 0
        self._seq: int = 0

    def startup(self) -> None:
        torch.set_num_threads(4)
        cfg = TTS_Config(
            {
                "custom": dict(
                    TTS_Config.default_configs.get(self.version, TTS_Config.default_configs["v2ProPlus"]),
                    device="cuda",
                    is_half=bool(self.gpu["is_half"]),
                    t2s_weights_path=self.gpt_path,
                    vits_weights_path=self.sovits_path,
                )
            }
        )
        t0 = time.perf_counter()
        self.engine = TTS(cfg)
        self._init_t2s_accel()
        print(
            f"[native_cuda] 引擎加载完成 ({(time.perf_counter() - t0):.2f}s) "
            f"gpu={self.gpu['name']} sm={self.gpu['compute_cap']} vram={self.gpu['vram_mb']}MB "
            f"half={self.gpu['is_half']} accel={self.accel_backend or 'naive'} iv={self.stream_interval}",
            flush=True,
        )
        # 若提供了预热参考音频，则执行一次极短预热以完成 CUDA Graph 与 VITS 内核初始化
        if ARGS.ref_audio and Path(ARGS.ref_audio).is_file() and ARGS.prompt_text:
            try:
                tw = time.perf_counter()
                for _ in self.synthesize_pcm_chunks(
                    text="你好。",
                    text_lang="zh",
                    ref_audio_path=ARGS.ref_audio,
                    prompt_text=ARGS.prompt_text,
                    prompt_lang="zh",
                ):
                    pass
                print(f"[native_cuda] 预热完成 ({(time.perf_counter() - tw):.2f}s)", flush=True)
            except Exception as exc:
                print(f"[native_cuda] 预热跳过: {exc}", flush=True)

    def _init_t2s_accel(self) -> None:
        assert self.engine is not None
        self.accel_ready = False
        self.accel_backend = ""
        if self.engine.t2s_accel is not None:
            try:
                self.engine.t2s_accel.close()
            except Exception:
                pass
            self.engine.t2s_accel = None
        if T2SRequest is None:
            return
        try:
            accel = create_acceleration(
                self.engine.configs.t2s_weights_path,
                device=torch.device(self.engine.configs.device),
                dtype=self.engine.precision,
                max_batch_size=1,
                use_cuda_graph=True,
                use_flash_attention=True,
            )
            if accel is not None and accel.prepare(use_cuda_graph=True, use_flash_attention=True):
                self.engine.t2s_accel = accel
                self.accel_ready = True
                self.accel_backend = str(getattr(accel, "backend", "cuda_graph"))
        except Exception as exc:
            print(f"[native_cuda] T2S CUDA Graph 初始化失败，回退常规模式: {exc}", flush=True)

    def set_gpt_weights(self, weights_path: str) -> None:
        resolved = str(Path(weights_path).resolve())
        with self.lock:
            assert self.engine is not None
            if resolved == self.gpt_path:
                return
            self.engine.init_t2s_weights(resolved)
            self.gpt_path = resolved
            self._init_t2s_accel()
            torch.cuda.empty_cache()

    def set_sovits_weights(self, weights_path: str) -> None:
        resolved = str(Path(weights_path).resolve())
        with self.lock:
            assert self.engine is not None
            if resolved == self.sovits_path:
                return
            self.engine.init_vits_weights(resolved)
            self.sovits_path = resolved
            self._ge_cache.clear()
            torch.cuda.empty_cache()

    def _get_cached_ge(self, ref_audio_path: str) -> tuple[torch.Tensor, torch.Tensor]:
        assert self.engine is not None
        sig = _file_sig(ref_audio_path)
        hit = self._ge_cache.get(ref_audio_path)
        if hit is not None and hit[0] == sig:
            return hit[1], hit[2]

        spec, audio_tensor = self.engine.prompt_cache["refer_spec"][0]
        spec = spec.to(dtype=self.engine.precision, device=self.engine.configs.device)
        v = self.engine.vits_model
        refer_lengths = torch.LongTensor([spec.size(2)]).to(spec.device)
        refer_mask = torch.unsqueeze(commons.sequence_mask(refer_lengths, spec.size(2)), 1).to(spec.dtype)
        ge = v.ref_enc(spec[:, :704] * refer_mask, refer_mask) if v.version != "v1" else v.ref_enc(spec * refer_mask, refer_mask)
        if v.is_v2pro:
            sv_emb = self.engine.sv_model.compute_embedding3(audio_tensor)
            ge = v.prelu(ge + v.sv_emb(sv_emb).unsqueeze(-1))
        ge512 = v.ge_to512(ge.transpose(2, 1)).transpose(2, 1) if v.is_v2pro else ge
        if len(self._ge_cache) >= 8:
            self._ge_cache.pop(next(iter(self._ge_cache)))
        self._ge_cache[ref_audio_path] = (sig, ge, ge512)
        return ge, ge512

    @torch.no_grad()
    def synthesize_pcm_chunks(
        self,
        *,
        text: str,
        text_lang: str,
        ref_audio_path: str,
        prompt_text: str,
        prompt_lang: str,
        top_k: int = 15,
        top_p: float = 1.0,
        temperature: float = 1.0,
        repetition_penalty: float = 1.35,
    ):
        with self.lock:
            assert self.engine is not None
            engine = self.engine

            ref_path = str(Path(ref_audio_path).resolve()) if ref_audio_path else ""
            if ref_path and (
                ref_path != engine.prompt_cache["ref_audio_path"]
                or (engine.is_v2pro and engine.prompt_cache["refer_spec"][0][1] is None)
            ):
                engine.set_ref_audio(ref_path)

            pt = (prompt_text or "").strip("\n")
            if pt and pt[-1] not in ("。", "！", "？", ".", "!", "?", "，", ","):
                pt += "。" if prompt_lang != "en" else "."
            if pt and engine.prompt_cache["prompt_text"] != pt:
                phones, bert_features, norm_text = engine.text_preprocessor.segment_and_extract_feature_for_text(
                    pt, prompt_lang or "zh", engine.configs.version
                )
                engine.prompt_cache.update(
                    prompt_text=pt,
                    prompt_lang=prompt_lang or "zh",
                    phones=phones,
                    bert_features=bert_features,
                    norm_text=norm_text,
                )

            # 若未就绪 CUDA Graph 流式引擎，安全回退到内置 TTS.run 流式模式
            if not self.accel_ready or engine.t2s_accel is None or T2SRequest is None:
                opts = dict(
                    text=text,
                    text_lang=text_lang or "zh",
                    prompt_lang=prompt_lang or "zh",
                    prompt_text=pt,
                    ref_audio_path=ref_path,
                    text_split_method="cut0",
                    batch_size=1,
                    split_bucket=False,
                    parallel_infer=False,
                    streaming_mode=True,
                    min_chunk_length=self.stream_interval,
                    fixed_length_chunk=True,
                    fragment_interval=0.05,
                )
                for _sr, pcm in engine.run(opts):
                    if len(pcm):
                        yield pcm.tobytes()
                return

            ge, ge512 = self._get_cached_ge(ref_path)
            phones_list, bert_features, _ = engine.text_preprocessor.segment_and_extract_feature_for_text(
                text, text_lang or "zh", engine.configs.version
            )
            if not phones_list:
                return

            all_bert = torch.cat([engine.prompt_cache["bert_features"], bert_features], 1).to(
                dtype=engine.precision, device=engine.configs.device
            )
            all_phones = torch.LongTensor(engine.prompt_cache["phones"] + phones_list).to(engine.configs.device)
            phones_tensor = torch.LongTensor(phones_list).unsqueeze(0).to(engine.configs.device)
            prompt_sem = engine.prompt_cache["prompt_semantic"].unsqueeze(0).to(engine.configs.device)

            self._seq += 1
            req = T2SRequest(
                x=[all_phones],
                x_lens=torch.tensor([all_phones.shape[0]], dtype=torch.long),
                prompts=prompt_sem,
                bert_feature=[all_bert],
                valid_length=1,
                top_k=int(top_k),
                top_p=float(top_p),
                temperature=float(temperature),
                early_stop_num=int(engine.configs.hz * engine.configs.max_sec),
                repetition_penalty=float(repetition_penalty),
                use_cuda_graph=engine.t2s_accel.graph_enabled,
                request_id=f"siren-{self._seq}",
                stream_interval=self.stream_interval,
                return_partial=True,
            )

            v = engine.vits_model
            upsample_rate = math.prod(v.upsample_rates) * (2 if v.semantic_frame_rate == "25hz" else 1)
            overlap_length = self.overlap_length
            overlap_size = math.ceil(overlap_length * upsample_rate)

            previous_tokens: list[torch.Tensor] = []
            last_audio_chunk: torch.Tensor | None = None
            last_latent: torch.Tensor | None = None
            is_first_chunk = True
            emitted_count = 0

            def decode_chunk(sem_chunk: torch.Tensor, is_final: bool) -> bytes:
                nonlocal last_audio_chunk, last_latent, is_first_chunk
                previous_tokens.append(sem_chunk)
                full_sem = torch.cat(previous_tokens, dim=-1)
                ov_len = (
                    overlap_length + (10 - sem_chunk.shape[-1])
                    if (not is_first_chunk and sem_chunk.shape[-1] < 10)
                    else overlap_length
                )

                y_lengths = torch.LongTensor([full_sem.size(1) * 2]).to(full_sem.device)
                text_lengths = torch.LongTensor([phones_tensor.size(-1)]).to(phones_tensor.device)
                quantized = v.quantizer.decode(full_sem.unsqueeze(0))
                if v.semantic_frame_rate == "25hz":
                    quantized = torch.nn.functional.interpolate(
                        quantized, size=int(quantized.shape[-1] * 2), mode="nearest"
                    )
                    res_len = 2 * (sem_chunk.shape[-1] + ov_len) if not is_first_chunk else None
                else:
                    res_len = (sem_chunk.shape[-1] + ov_len) if not is_first_chunk else None
                ov_frames = (
                    last_latent[:, :, -ov_len * (2 if v.semantic_frame_rate == "25hz" else 1) :]
                    if last_latent is not None
                    else None
                )
                _, m_p, logs_p, y_mask, y_, _ = v.enc_p(
                    quantized,
                    y_lengths,
                    phones_tensor,
                    text_lengths,
                    ge512,
                    1.0,
                    result_length=res_len,
                    overlap_frames=ov_frames,
                    padding_length=0,
                )
                z_p = m_p + torch.randn_like(m_p) * torch.exp(logs_p) * 0.5
                z = v.flow(z_p, y_mask, g=ge, reverse=True)
                audio_chunk = v.dec((z * y_mask)[:, :, :], g=ge).detach()[0, 0, :]

                if ov_len > overlap_length:
                    audio_chunk = audio_chunk[-int((overlap_length + sem_chunk.shape[-1]) * upsample_rate) :]
                audio_chunk_ = audio_chunk
                if is_first_chunk and not is_final:
                    is_first_chunk = False
                    audio_chunk_ = audio_chunk_[:-overlap_size]
                elif is_first_chunk and is_final:
                    is_first_chunk = False
                elif not is_first_chunk:
                    audio_chunk_ = engine.sola_algorithm([last_audio_chunk, audio_chunk_], overlap_size)
                    audio_chunk_ = (
                        audio_chunk_[last_audio_chunk.shape[0] - overlap_size : -overlap_size]
                        if not is_final
                        else audio_chunk_[last_audio_chunk.shape[0] - overlap_size :]
                    )
                last_latent = y_
                last_audio_chunk = audio_chunk

                max_a = torch.abs(audio_chunk_).max()
                if max_a > 1:
                    audio_chunk_ = audio_chunk_ / max_a
                pcm = (audio_chunk_.cpu().numpy() * 32768).astype(np.int16)
                return pcm.tobytes()

            for resp in engine.t2s_accel.engine.stream_generate(req):
                if resp.exception is not None:
                    raise resp.exception
                if not resp.finished:
                    tok = resp.tokens[0].to(device=engine.configs.device, dtype=torch.long).unsqueeze(0)
                    if tok.numel() > 0:
                        emitted_count += tok.shape[-1]
                        yield decode_chunk(tok, is_final=False)
                else:
                    full_tok = resp.result.result[0]
                    rem = full_tok[emitted_count:]
                    if rem.numel() > 0:
                        tok = rem.to(device=engine.configs.device, dtype=torch.long).unsqueeze(0)
                        yield decode_chunk(tok, is_final=True)
                    elif last_audio_chunk is not None:
                        tail = last_audio_chunk[-overlap_size:]
                        max_a = torch.abs(tail).max()
                        if max_a > 1:
                            tail = tail / max_a
                        yield (tail.cpu().numpy() * 32768).astype(np.int16).tobytes()

            self._req_count += 1
            if self._req_count % 60 == 0:
                torch.cuda.empty_cache()


svc = NativeCudaEngine()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await asyncio.to_thread(svc.startup)
    yield


app = FastAPI(title="SirenPet Native CUDA Streaming TTS", lifespan=lifespan)


@app.get("/health")
def health():
    return {
        "ok": True,
        "engine": "native_cuda_stream",
        "sample_rate": 32000,
        "gpu": svc.gpu,
        "accel_ready": svc.accel_ready,
        "accel_backend": svc.accel_backend or "naive",
        "stream_interval": svc.stream_interval,
        "gpt_weights": svc.gpt_path,
        "sovits_weights": svc.sovits_path,
    }


@app.get("/set_gpt_weights")
async def set_gpt_weights(weights_path: str = Query(...)):
    try:
        await asyncio.to_thread(svc.set_gpt_weights, weights_path)
        return {"ok": True, "gpt_weights": svc.gpt_path, "accel_backend": svc.accel_backend}
    except Exception as exc:
        return JSONResponse(status_code=500, content={"ok": False, "error": str(exc)})


@app.get("/set_sovits_weights")
async def set_sovits_weights(weights_path: str = Query(...)):
    try:
        await asyncio.to_thread(svc.set_sovits_weights, weights_path)
        return {"ok": True, "sovits_weights": svc.sovits_path}
    except Exception as exc:
        return JSONResponse(status_code=500, content={"ok": False, "error": str(exc)})


@app.post("/tts")
async def tts_endpoint(request: Request):
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"error": "invalid json"})

    text = str((payload or {}).get("text") or "").strip()
    if not text:
        return JSONResponse(status_code=400, content={"error": "text is required"})

    ref_audio_path = str((payload or {}).get("ref_audio_path") or ARGS.ref_audio or "").strip()
    prompt_text = str((payload or {}).get("prompt_text") or ARGS.prompt_text or "").strip()
    text_lang = str((payload or {}).get("text_lang") or "zh").strip()
    prompt_lang = str((payload or {}).get("prompt_lang") or "zh").strip()

    async def _stream():
        loop = asyncio.get_running_loop()
        q: asyncio.Queue[bytes | Exception | None] = asyncio.Queue()

        def _producer():
            try:
                for chunk in svc.synthesize_pcm_chunks(
                    text=text,
                    text_lang=text_lang,
                    ref_audio_path=ref_audio_path,
                    prompt_text=prompt_text,
                    prompt_lang=prompt_lang,
                ):
                    if chunk:
                        loop.call_soon_threadsafe(q.put_nowait, chunk)
            except Exception as exc:
                loop.call_soon_threadsafe(q.put_nowait, exc)
            finally:
                loop.call_soon_threadsafe(q.put_nowait, None)

        threading.Thread(target=_producer, daemon=True).start()
        yield make_wav_header(sample_rate=32000)
        while True:
            item = await q.get()
            if item is None:
                break
            if isinstance(item, Exception):
                raise item
            yield item

    return StreamingResponse(_stream(), media_type="audio/wav", headers={"Cache-Control": "no-store"})


if __name__ == "__main__":
    uvicorn.run(app, host=ARGS.host, port=ARGS.port, workers=1, log_level="warning")
