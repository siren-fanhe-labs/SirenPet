#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""硬件与本地推理环境探测（供语音网关、原生 CUDA 流式后端与启动自检共用）。

覆盖显卡分级：
  - RTX 50 系 (Blackwell, SM >= 12.0): 需要 cu128 PyTorch，启用 FP16 + FlashAttn/CUDA Graph，stream_interval=16
  - RTX 40 / 30 系 (Ada/Ampere, SM 8.0~8.9，如 RTX 3060/4060): 兼容 cu118/cu128，启用 FP16 + FlashAttn/CUDA Graph
      * >= 6 GB 显存: stream_interval=16
      * 4~6 GB 显存: stream_interval=24
  - RTX 20 系 (Turing, SM 7.5): 兼容 cu118/cu128，FP16 + torch_static_cuda_graph (无 FlashAttn)，stream_interval=24
  - GTX 16 系 (Turing SM 7.5, 部分卡 FP16 易溢或慢): 自动禁用 FP16 (is_half=False)，stream_interval=24
  - < 3.5 GB 显存 / 旧架构 (SM < 7.0) / 无 N 卡: 推荐 genie_onnx（Hybrid DML+CPU 或 CPU 限线程）
"""

from __future__ import annotations

import os
import re
import subprocess
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any


@dataclass
class GpuInfo:
    has_nvidia: bool = False
    name: str = ""
    compute_cap: float = 0.0
    vram_mb: int = 0
    driver_version: str = ""
    arch_tier: str = "none"  # blackwell / ada_ampere / turing_rtx / turing_gtx16 / legacy / none
    cuda_streaming_supported: bool = False
    recommended_is_half: bool = True
    recommended_stream_interval: int = 16
    recommended_cuda_tier: str = ""  # cu128 / cu118
    reason: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def detect_nvidia_gpu() -> GpuInfo:
    """通过 nvidia-smi 探测本机 NVIDIA 显卡规格，失败时安全返回无 N 卡。"""
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,compute_cap,memory.total,driver_version",
                "--format=csv,noheader,nounits",
            ],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=4,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception:
        return GpuInfo(reason="未检测到 NVIDIA 显卡或 nvidia-smi 不可用")

    best: GpuInfo | None = None
    for line in out.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 3:
            continue
        name = parts[0]
        try:
            cc = float(parts[1])
        except ValueError:
            cc = 0.0
        try:
            vram = int(float(parts[2]))
        except ValueError:
            vram = 0
        driver = parts[3] if len(parts) >= 4 else ""

        info = classify_gpu(name=name, compute_cap=cc, vram_mb=vram, driver_version=driver)
        if best is None or (info.cuda_streaming_supported, info.vram_mb, info.compute_cap) > (
            best.cuda_streaming_supported,
            best.vram_mb,
            best.compute_cap,
        ):
            best = info

    return best or GpuInfo(reason="nvidia-smi 未返回可用显卡")


def classify_gpu(name: str, compute_cap: float, vram_mb: int, driver_version: str = "") -> GpuInfo:
    """根据显卡名称、SM 算力与显存给出最优推理配置（可离线单元测试）。"""
    is_blackwell = compute_cap >= 12.0 or bool(re.search(r"RTX\s*50|B100|B200|RTX\s*PRO\s*6", name, re.I))
    is_gtx16 = bool(re.search(r"GTX\s*16\d{2}", name, re.I))

    if is_blackwell:
        tier = "blackwell"
        cuda_tier = "cu128"
    elif compute_cap >= 8.0:
        tier = "ada_ampere"  # RTX 3060 / 3070 / 3080 / 3090 / 4060 / 4070 / 4090 等
        cuda_tier = "cu118"
    elif compute_cap >= 7.5:
        tier = "turing_gtx16" if is_gtx16 else "turing_rtx"
        cuda_tier = "cu118"
    else:
        tier = "legacy"
        cuda_tier = "cu118"

    if vram_mb < 3500:
        return GpuInfo(
            has_nvidia=True,
            name=name,
            compute_cap=compute_cap,
            vram_mb=vram_mb,
            driver_version=driver_version,
            arch_tier=tier,
            cuda_streaming_supported=False,
            recommended_is_half=not is_gtx16,
            recommended_stream_interval=24,
            recommended_cuda_tier=cuda_tier,
            reason=f"显存 {vram_mb} MiB 不足（原生 CUDA 建议 >= 4 GB），推荐 Genie ONNX",
        )

    if compute_cap > 0 and compute_cap < 7.0:
        return GpuInfo(
            has_nvidia=True,
            name=name,
            compute_cap=compute_cap,
            vram_mb=vram_mb,
            driver_version=driver_version,
            arch_tier=tier,
            cuda_streaming_supported=False,
            recommended_is_half=False,
            recommended_stream_interval=32,
            recommended_cuda_tier=cuda_tier,
            reason=f"算力 SM {compute_cap:.1f} 偏旧，推荐 Genie ONNX",
        )

    is_half = not is_gtx16
    # RTX 3060/4060/5060 等 >= 6GB 显存跑 iv=16 可实现 ~140~220ms 首包 + RTF < 0.35；
    # 4GB 显存或 Turing 卡使用 iv=24 兼顾更低 VITS 调用频次与吞吐余量。
    if tier in ("blackwell", "ada_ampere") and vram_mb >= 5500:
        interval = 16
    else:
        interval = 24

    return GpuInfo(
        has_nvidia=True,
        name=name,
        compute_cap=compute_cap,
        vram_mb=vram_mb,
        driver_version=driver_version,
        arch_tier=tier,
        cuda_streaming_supported=True,
        recommended_is_half=is_half,
        recommended_stream_interval=interval,
        recommended_cuda_tier=cuda_tier,
        reason=f"支持原生 CUDA 流式加速（{tier}, SM {compute_cap:.1f}, {vram_mb} MiB, is_half={is_half}, iv={interval}）",
    )


def _classify_gsv_dir(folder: Path) -> str:
    lower = folder.name.lower()
    if "cu128" in lower or "v5" in lower or ("50xx" in lower and "non50xx" not in lower):
        return "cu128"
    if "cu118" in lower or "non50xx" in lower:
        return "cu118"
    return "unknown"


def _find_gsv_python(gsv_dir: Path) -> Path | None:
    for cand in (
        gsv_dir / "runtime" / "python.exe",
        gsv_dir / "python" / "python.exe",
        gsv_dir / ".venv" / "Scripts" / "python.exe",
    ):
        if cand.is_file():
            return cand.resolve()
    return None


def discover_gsv_runtime(repo_root: Path, gpu: GpuInfo | None = None, explicit_dir: str = "") -> tuple[Path | None, Path | None]:
    """扫描兼容当前显卡的本地 GPT-SoVITS 目录与 python.exe，返回 (gsv_dir, python_exe)。"""
    gpu = gpu or detect_nvidia_gpu()
    candidates: list[Path] = []

    for raw in (explicit_dir, os.environ.get("SIREN_GSV_DIR", "")):
        raw = str(raw or "").strip()
        if raw:
            candidates.append(Path(raw).expanduser().resolve())

    # 沿 repo_root 向上最多 6 层扫描（兼容打包版 dist/win-unpacked/resources 与同级/上级 tools 及 nikke_live_tool/tools）
    roots: list[Path] = []
    cur = repo_root.resolve()
    for _ in range(7):
        roots.append(cur)
        roots.append(cur / "tools")
        roots.append(cur / "nikke_live_tool" / "tools")
        if cur.parent == cur:
            break
        cur = cur.parent
    for root in roots:
        if not root.is_dir():
            continue
        try:
            for child in sorted(root.iterdir()):
                if child.is_dir() and "gpt-sovits" in child.name.lower():
                    candidates.append(child.resolve())
        except OSError:
            continue

    seen: set[str] = set()
    valid: list[tuple[Path, Path, str]] = []
    for c in candidates:
        key = str(c).lower()
        if key in seen or not c.is_dir():
            continue
        seen.add(key)
        if not (c / "GPT_SoVITS" / "TTS_infer_pack" / "TTS.py").is_file():
            continue
        py = _find_gsv_python(c)
        if py is not None:
            valid.append((c, py, _classify_gsv_dir(c)))

    if not valid:
        return None, None

    # Blackwell (RTX 50xx) 必须优先且仅允许 cu128；RTX 20/30/40 系 cu128/cu118 均可
    if gpu.arch_tier == "blackwell":
        for d, py, tier in valid:
            if tier == "cu128":
                return d, py
        return None, None

    # 3060 / 4060 / 2060：优先 cu128（含最新 FlashAttn/CUDA Graph 加速），其次 cu118，最后任意
    for prefer in ("cu128", "cu118", "unknown"):
        for d, py, tier in valid:
            if tier == prefer:
                return d, py
    return valid[0][0], valid[0][1]


def recommended_cpu_intra_threads() -> int:
    """针对 Intel 大小核高线程 CPU 防线程风暴：默认收敛到 4 物理核级别（可通过环境变量覆盖）。"""
    env_val = os.environ.get("GENIE_CPU_THREADS", "").strip()
    if env_val.isdigit() and int(env_val) > 0:
        return int(env_val)
    logical = os.cpu_count() or 4
    if logical >= 16:
        return 4
    if logical >= 8:
        return 4
    return max(2, logical // 2)


def parse_driver_version(version_str: str) -> tuple[int, int]:
    """解析 NVIDIA 驱动版本号（如 '573.01' -> (573, 1)），失败返回 (0, 0)。"""
    m = re.match(r"^\s*(\d+)(?:\.(\d+))?", str(version_str or ""))
    if not m:
        return (0, 0)
    return (int(m.group(1)), int(m.group(2) or 0))


def check_driver_for_cuda_tier(driver_version: str, cuda_tier: str) -> tuple[bool, int, str]:
    """检查 NVIDIA 显卡驱动版本是否满足对应 CUDA 运行时要求。

    返回 (driver_ok, min_major, reason)。
    - cu128 (CUDA 12.8): 需 Windows NVIDIA 驱动 >= 570
    - cu118 (CUDA 11.8): 需 Windows NVIDIA 驱动 >= 520
    """
    tier = (cuda_tier or "").strip().lower()
    min_major = 570 if tier == "cu128" else (520 if tier == "cu118" else 0)
    if min_major <= 0:
        return True, 0, ""
    major, _ = parse_driver_version(driver_version)
    if major <= 0:
        return True, min_major, "未读取到驱动版本号，跳过驱动校验"
    if major < min_major:
        return (
            False,
            min_major,
            f"当前 NVIDIA 驱动 {driver_version} 偏旧，{tier} 运行时要求驱动 >= {min_major}（请更新显卡驱动）",
        )
    return True, min_major, f"驱动 {driver_version} 满足 {tier}（>= {min_major}）"


def probe_system(repo_root: Path, explicit_gsv_dir: str = "") -> dict[str, Any]:
    gpu = detect_nvidia_gpu()
    gsv_dir, gsv_py = discover_gsv_runtime(repo_root, gpu=gpu, explicit_dir=explicit_gsv_dir)
    gsv_tier = _classify_gsv_dir(gsv_dir) if gsv_dir is not None else ""
    effective_tier = gsv_tier if gsv_tier in ("cu128", "cu118") else gpu.recommended_cuda_tier
    driver_ok, driver_min_major, driver_reason = (
        check_driver_for_cuda_tier(gpu.driver_version, effective_tier)
        if gpu.has_nvidia
        else (False, 0, "未检测到 NVIDIA 显卡驱动")
    )
    can_native = bool(
        gpu.cuda_streaming_supported
        and gsv_dir is not None
        and gsv_py is not None
        and driver_ok
    )
    return {
        "cpu_logical": os.cpu_count() or 0,
        "recommended_cpu_threads": recommended_cpu_intra_threads(),
        "gpu": gpu.to_dict(),
        "gsv_dir": str(gsv_dir) if gsv_dir else "",
        "gsv_python": str(gsv_py) if gsv_py else "",
        "gsv_tier": gsv_tier,
        "driver_ok": driver_ok,
        "driver_min_major": driver_min_major,
        "driver_reason": driver_reason,
        "native_cuda_ready": can_native,
        "recommended_provider": "gpt_sovits" if can_native else "genie_onnx",
    }
