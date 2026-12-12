#!/usr/bin/env python
# -*- coding: utf-8 -*-
r"""GPT-SoVITS 训练快速启动器（自动检测显卡与 cu118/cu128 匹配，一键进训练 WebUI）。

用法：
  # 1. 检测本机 GPU 和可用的 GPT-SoVITS 训练目录
  python voice_studio/train_launcher.py --check

  # 2. 为一组 wav 文件生成 GPT-SoVITS 标注清单 (.list)
  python voice_studio/train_launcher.py --prepare-list dataset/my_voice/wavs --speaker my_voice

  # 3. 启动匹配的 GPT-SoVITS WebUI（数据集处理 + 训练）
  python voice_studio/train_launcher.py --webui
  python voice_studio/train_launcher.py --webui --gsv-dir D:\path\to\GPT-SoVITS
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(errors="replace")
        except Exception:
            pass

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent


def detect_gpu() -> dict:
    """通过 nvidia-smi 检测显卡名称和 Compute Capability，判断是否为 RTX 50 系 Blackwell。"""
    info = {"name": "unknown", "compute": 0.0, "memory_mb": 0, "is_blackwell": False}
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,compute_cap,memory.total",
                "--format=csv,noheader,nounits",
            ],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
        for line in out.splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 2:
                name = parts[0]
                compute = float(parts[1])
                mem = int(parts[2]) if len(parts) >= 3 and parts[2].isdigit() else 0
                is_bw = compute >= 12.0 or bool(re.search(r"RTX\s*50|B100|B200|RTX\s*PRO\s*6", name, re.I))
                return {"name": name, "compute": compute, "memory_mb": mem, "is_blackwell": is_bw}
    except Exception:
        pass
    return info


def discover_gsv_dirs(explicit: str = "") -> list[Path]:
    """按优先级寻找本地 GPT-SoVITS 训练目录。"""
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit).expanduser().resolve())
    env_dir = os.environ.get("SIREN_GSV_DIR", "").strip()
    if env_dir:
        candidates.append(Path(env_dir).expanduser().resolve())

    # 兼容仓库内及上级 tools/ 常见放置位置
    for search_root in (REPO_ROOT, REPO_ROOT / "tools", REPO_ROOT.parent / "tools"):
        if search_root.is_dir():
            for child in sorted(search_root.iterdir()):
                if child.is_dir() and "gpt-sovits" in child.name.lower():
                    candidates.append(child.resolve())

    seen = set()
    valid: list[Path] = []
    for c in candidates:
        key = str(c).lower()
        if key in seen or not c.is_dir():
            continue
        seen.add(key)
        if (c / "webui.py").is_file() or (c / "go-webui.bat").is_file():
            valid.append(c)
    return valid


def classify_gsv_tier(folder: Path) -> str:
    lower = folder.name.lower()
    if "cu128" in lower or "v5" in lower or "50xx" in lower and "non50xx" not in lower:
        return "cu128"
    if "cu118" in lower or "non50xx" in lower:
        return "cu118"
    return "unknown"


def pick_best_gsv(dirs: list[Path], is_blackwell: bool) -> Path | None:
    if not dirs:
        return None
    need = "cu128" if is_blackwell else "cu118"
    for d in dirs:
        if classify_gsv_tier(d) == need:
            return d
    return dirs[0]


def prepare_list_from_dir(wav_dir: Path, speaker: str, language: str, out_file: Path | None) -> Path:
    if not wav_dir.is_dir():
        sys.exit(f"[错误] wav 目录不存在: {wav_dir}")
    wavs = sorted(wav_dir.glob("*.wav"))
    if not wavs:
        sys.exit(f"[错误] {wav_dir} 下没有 .wav 文件")

    target = out_file or (wav_dir.parent / f"{speaker}.list")
    lines = []
    with_text = 0
    for wp in wavs:
        text = ""
        for ext in (".txt", ".lab"):
            tp = wp.with_suffix(ext)
            if tp.is_file():
                text = tp.read_text(encoding="utf-8", errors="replace").strip().replace("\n", " ")
                break
        if text:
            with_text += 1
        lines.append(f"{wp.resolve()}|{speaker}|{language.upper()}|{text}")

    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"[list] 已生成 {target}（共 {len(lines)} 条，已有文本 {with_text} 条）")
    return target


def launch_webui(gsv_dir: Path) -> None:
    bat = gsv_dir / "go-webui.bat"
    py = gsv_dir / "runtime" / "python.exe"
    webui_py = gsv_dir / "webui.py"

    print(f"[train] 启动 GPT-SoVITS WebUI: {gsv_dir}")
    print("[tip] 训练完成后如需导出到桌宠 ONNX，请务必选择 V2 / V2ProPlus 架构（V3/V4 暂不支持转 ONNX）。")
    if py.is_file() and webui_py.is_file():
        subprocess.run([str(py), str(webui_py)], cwd=str(gsv_dir), check=False)
    elif bat.is_file():
        subprocess.run(["cmd", "/c", str(bat)], cwd=str(gsv_dir), check=False)
    else:
        sys.exit(f"[错误] {gsv_dir} 中缺少 runtime/python.exe + webui.py 或 go-webui.bat")


def main() -> None:
    parser = argparse.ArgumentParser(description="SirenPet GPT-SoVITS 训练快速启动器")
    parser.add_argument("--check", action="store_true", help="检测 GPU 与本地 GPT-SoVITS 训练目录")
    parser.add_argument("--webui", action="store_true", help="启动匹配的 GPT-SoVITS WebUI")
    parser.add_argument("--gsv-dir", default="", help="手动指定 GPT-SoVITS 目录（也可设环境变量 SIREN_GSV_DIR）")
    parser.add_argument("--prepare-list", default="", help="把指定目录的 wav(+同名txt) 生成 .list 清单")
    parser.add_argument("--speaker", default="my_voice", help="--prepare-list 使用的说话人名")
    parser.add_argument("--lang", default="ZH", help="--prepare-list 语言代码")
    parser.add_argument("--list-out", default="", help="--prepare-list 输出文件路径")
    args = parser.parse_args()

    if args.prepare_list:
        out = Path(args.list_out).expanduser().resolve() if args.list_out else None
        prepare_list_from_dir(Path(args.prepare_list).expanduser().resolve(), args.speaker, args.lang, out)
        return

    gpu = detect_gpu()
    need_tier = "cu128" if gpu["is_blackwell"] else "cu118"
    dirs = discover_gsv_dirs(args.gsv_dir)
    chosen = pick_best_gsv(dirs, gpu["is_blackwell"])

    print(
        f"[gpu] {gpu['name']} | SM {gpu['compute']:.1f} | {gpu['memory_mb']} MB "
        f"-> 推荐 {need_tier}"
    )
    if dirs:
        print("[gsv] 发现可用训练目录：")
        for d in dirs:
            mark = " <-- 推荐" if d == chosen else ""
            print(f"  - [{classify_gsv_tier(d)}] {d}{mark}")
    else:
        print("[gsv] 未自动发现 GPT-SoVITS 目录；请使用 --gsv-dir 指定或设置 SIREN_GSV_DIR。")

    if args.webui:
        if not chosen:
            sys.exit("[错误] 找不到可启动的 GPT-SoVITS 目录，请用 --gsv-dir 指定。")
        tier = classify_gsv_tier(chosen)
        if gpu["is_blackwell"] and tier == "cu118":
            print("[warn] 当前显卡为 RTX 50 系（Blackwell），cu118 运行时可能报 no kernel image！")
        launch_webui(chosen)
    elif not args.check:
        parser.print_help()


if __name__ == "__main__":
    main()
