#!/usr/bin/env python
# -*- coding: utf-8 -*-
r"""一键音色打包器：把训练权重 / 已有 ONNX / 参考音频打成标准 voices/<id>/ 音色包。

常用示例：
  # 1. 把训练好的 .ckpt + .pth 转成 ONNX 并打包进 voices/my_voice/
  python voice_studio/pack_voice.py --id my_voice --name 我的音色 --source D:\train\my_voice --ref-dir dataset/my_voice/ref_audio --convert-onnx --force

  # 2. 已有现成 ONNX 9件套，直接打包成可热切换的音色包
  python voice_studio/pack_voice.py --id siren --name 赛莲 --onnx-dir path/to/onnx_models --ref-dir path/to/ref_audio --prompt-text "感觉只要穿上这条裙子，就能等来王子殿下。" --force

  # 3. 顺便输出 .voicepack.zip 便于分享或挂 GitHub Releases
  python voice_studio/pack_voice.py ... --zip
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(errors="replace")
        except Exception:
            pass

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent
DEFAULT_VOICES_ROOT = REPO_ROOT / "voices"
CONVERT_SCRIPT = HERE / "convert_to_onnx.py"

REQUIRED_ONNX_FILES = (
    "t2s_encoder_fp32.onnx",
    "t2s_encoder_fp32.bin",
    "t2s_first_stage_decoder_fp32.onnx",
    "t2s_shared_fp16.bin",
    "t2s_stage_decoder_fp32.onnx",
    "vits_fp32.onnx",
    "vits_fp16.bin",
    "prompt_encoder_fp32.onnx",
    "prompt_encoder_fp16.bin",
)

EMOTION_KEYS = ("neutral", "happy", "sad", "angry")


def validate_voice_id(voice_id: str) -> str:
    vid = str(voice_id or "").strip()
    if not vid or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,47}", vid):
        sys.exit(f"[错误] 音色 ID 非法（仅允许字母/数字/下划线/短横线，且不以符号开头）: {voice_id!r}")
    if vid.startswith("_"):
        sys.exit("[错误] 音色 ID 不能以下划线开头")
    return vid


def find_latest(folder: Path, pattern: str) -> Path | None:
    hits = sorted(folder.glob(pattern), key=lambda p: p.stat().st_mtime, reverse=True)
    return hits[0] if hits else None


def copy_ref_audios(ref_dir: Path, dst_ref_dir: Path, default_prompt: str, voice_id: str) -> dict[str, dict[str, str]]:
    """复制参考音频并构造 voice.json 的 ref_audio 映射。支持 record_dataset.py 生成的 ref_manifest.json。"""
    dst_ref_dir.mkdir(parents=True, exist_ok=True)
    result: dict[str, dict[str, str]] = {}

    manifest_path = ref_dir / "ref_manifest.json"
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8")) or {}
        for emo, entry in manifest.items():
            if not isinstance(entry, dict):
                continue
            src = (ref_dir / str(entry.get("path") or "")).resolve()
            if src.is_file():
                dst_name = f"{emo}{src.suffix.lower()}"
                shutil.copy2(src, dst_ref_dir / dst_name)
                result[str(emo)] = {
                    "path": f"ref_audio/{dst_name}",
                    "prompt_text": str(entry.get("prompt_text") or default_prompt).strip(),
                }
        if result:
            return result

    # 无 manifest 时按常见命名自动匹配 neutral / happy / sad / angry
    for emo in EMOTION_KEYS:
        candidates = [f"{emo}.wav", f"{voice_id}_{emo}.wav", f"siren_{emo}.wav"]
        if emo == "neutral":
            candidates += [f"{voice_id}.wav", "siren.wav"]
        for name in candidates:
            src = ref_dir / name
            if src.is_file():
                dst_name = f"{emo}.wav"
                shutil.copy2(src, dst_ref_dir / dst_name)
                result[emo] = {
                    "path": f"ref_audio/{dst_name}",
                    "prompt_text": default_prompt,
                }
                break

    # 兜底：目录下若只有一个任意 wav，就作为 neutral
    if not result:
        wavs = sorted(ref_dir.glob("*.wav"))
        if wavs:
            shutil.copy2(wavs[0], dst_ref_dir / "neutral.wav")
            result["neutral"] = {"path": "ref_audio/neutral.wav", "prompt_text": default_prompt}

    return result


def run_onnx_conversion(
    ckpt: Path,
    pth: Path,
    out_onnx_dir: Path,
    convert_python: str,
    conda_env: str,
) -> None:
    cmd: list[str]
    if convert_python:
        cmd = [convert_python]
    elif shutil.which("conda"):
        cmd = ["conda", "run", "--no-capture-output", "-n", conda_env, "python"]
    else:
        cmd = [sys.executable]

    cmd += [
        str(CONVERT_SCRIPT),
        "--model-dir",
        str(ckpt.parent),
        "--ckpt",
        str(ckpt),
        "--pth",
        str(pth),
        "--output-dir",
        str(out_onnx_dir),
        "--force",
    ]
    print(f"[convert] 执行 ONNX 转换: {' '.join(cmd)}")
    proc = subprocess.run(cmd, check=False)
    if proc.returncode != 0:
        sys.exit(f"[错误] ONNX 转换失败（exit={proc.returncode}）")


def verify_onnx_dir(onnx_dir: Path) -> None:
    missing = [f for f in REQUIRED_ONNX_FILES if not (onnx_dir / f).is_file()]
    if missing:
        sys.exit(f"[错误] ONNX 目录不完整（{onnx_dir}），缺少: {', '.join(missing)}")


def zip_voice_pack(pack_dir: Path, zip_path: Path) -> None:
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(pack_dir.rglob("*")):
            if f.is_file():
                zf.write(f, arcname=f"{pack_dir.name}/{f.relative_to(pack_dir).as_posix()}")
    size_mb = zip_path.stat().st_size / (1024 * 1024)
    print(f"[zip] 已生成压缩音色包: {zip_path} ({size_mb:.1f} MB)")


def main() -> None:
    parser = argparse.ArgumentParser(description="SirenPet 一键音色包打包工具")
    parser.add_argument("--id", required=True, help="音色包唯一 ID（如 siren / cinderella）")
    parser.add_argument("--name", default="", help="显示名称（如 赛莲，默认同 --id）")
    parser.add_argument("--language", default="zh", help="语言代码（默认 zh）")
    parser.add_argument("--source", default="", help="训练权重目录（自动找最新 .ckpt/.pth）")
    parser.add_argument("--ckpt", default="", help="显式指定 .ckpt 路径")
    parser.add_argument("--pth", default="", help="显式指定 .pth 路径")
    parser.add_argument("--onnx-dir", default="", help="已有 ONNX 9件套目录（与 --convert-onnx 二选一）")
    parser.add_argument("--convert-onnx", action="store_true", help="将 --source/.ckpt/.pth 自动转为 ONNX")
    parser.add_argument("--convert-python", default=os.environ.get("GENIE_CONVERT_PYTHON", ""), help="转换用 python.exe")
    parser.add_argument("--conda-env", default="genie_convert", help="转换用 conda 环境名")
    parser.add_argument("--include-native", action="store_true", help="同时把 .ckpt/.pth 复制进 native/ 目录")
    parser.add_argument("--ref-dir", default="", help="参考音频目录（支持 ref_manifest.json 或 4 情绪 wav）")
    parser.add_argument("--prompt-text", default="", help="参考音频默认台词（无 ref_manifest.json 时使用）")
    parser.add_argument("--default-emotion", default="neutral", help="默认情绪 key（neutral/happy/sad/angry）")
    parser.add_argument("--edge-voice", default="", help="可选：绑定 Edge-TTS 音色名（如 zh-CN-XiaoyiNeural）")
    parser.add_argument("--openai-voice", default="", help="可选：绑定 OpenAI TTS 音色名（如 nova）")
    parser.add_argument("--output-root", default=str(DEFAULT_VOICES_ROOT), help="音色库根目录（默认 voices/）")
    parser.add_argument("--zip", action="store_true", help="额外生成 <id>.voicepack.zip")
    parser.add_argument("--force", action="store_true", help="覆盖已存在的同名音色包")
    args = parser.parse_args()

    vid = validate_voice_id(args.id)
    display_name = args.name.strip() or vid
    output_root = Path(args.output_root).expanduser().resolve()
    pack_dir = output_root / vid

    if pack_dir.exists() and not args.force:
        sys.exit(f"[错误] 音色包已存在: {pack_dir}（加 --force 覆盖）")

    # 解析原生权重（如有）
    src_dir = Path(args.source).expanduser().resolve() if args.source else None
    ckpt = Path(args.ckpt).expanduser().resolve() if args.ckpt else (find_latest(src_dir, "*.ckpt") if src_dir else None)
    pth = Path(args.pth).expanduser().resolve() if args.pth else (find_latest(src_dir, "*.pth") if src_dir else None)

    if args.convert_onnx and (not ckpt or not pth or not ckpt.is_file() or not pth.is_file()):
        sys.exit("[错误] 开启 --convert-onnx 时必须提供有效的 --source 或 --ckpt / --pth")

    # 先写入临时目录，全部成功后原子替换，避免半成品污染 voices/
    output_root.mkdir(parents=True, exist_ok=True)
    stage_dir = output_root / f".{vid}.staging-{int(time.time())}"
    stage_dir.mkdir(parents=True, exist_ok=True)

    try:
        has_onnx = False
        if args.onnx_dir:
            src_onnx = Path(args.onnx_dir).expanduser().resolve()
            verify_onnx_dir(src_onnx)
            dst_onnx = stage_dir / "onnx"
            dst_onnx.mkdir(parents=True, exist_ok=True)
            for fname in REQUIRED_ONNX_FILES:
                shutil.copy2(src_onnx / fname, dst_onnx / fname)
            has_onnx = True
            print(f"[onnx] 已复制 9 个 ONNX 文件 <- {src_onnx}")
        elif args.convert_onnx:
            dst_onnx = stage_dir / "onnx"
            assert ckpt is not None and pth is not None
            run_onnx_conversion(ckpt, pth, dst_onnx, args.convert_python, args.conda_env)
            verify_onnx_dir(dst_onnx)
            has_onnx = True

        native_meta = {"ckpt": "", "pth": ""}
        if args.include_native and ckpt and pth and ckpt.is_file() and pth.is_file():
            dst_native = stage_dir / "native"
            dst_native.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ckpt, dst_native / ckpt.name)
            shutil.copy2(pth, dst_native / pth.name)
            native_meta = {"ckpt": f"native/{ckpt.name}", "pth": f"native/{pth.name}"}
            print(f"[native] 已复制原生权重: {ckpt.name}, {pth.name}")

        ref_audio: dict[str, dict[str, str]] = {}
        if args.ref_dir:
            src_ref = Path(args.ref_dir).expanduser().resolve()
            if not src_ref.is_dir():
                sys.exit(f"[错误] 参考音频目录不存在: {src_ref}")
            ref_audio = copy_ref_audios(src_ref, stage_dir / "ref_audio", args.prompt_text.strip(), vid)
            print(f"[ref] 已收录 {len(ref_audio)} 条参考音频: {', '.join(ref_audio.keys()) or '无'}")

        default_emo = args.default_emotion
        if ref_audio and default_emo not in ref_audio:
            default_emo = next(iter(ref_audio.keys()))

        meta = {
            "id": vid,
            "name": display_name,
            "language": args.language,
            "version": "v2proplus" if has_onnx else "",
            "onnx_dir": "onnx" if has_onnx else "",
            "native_weights": native_meta,
            "default_emotion": default_emo,
            "ref_audio": ref_audio,
            "edge_voice": args.edge_voice.strip(),
            "openai_voice": args.openai_voice.strip(),
            "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        }
        (stage_dir / "voice.json").write_text(
            json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )

        if pack_dir.exists():
            shutil.rmtree(pack_dir)
        stage_dir.rename(pack_dir)
    except BaseException:
        shutil.rmtree(stage_dir, ignore_errors=True)
        raise

    print(f"\n[done] 音色包构建完成: {pack_dir}")
    if args.zip:
        zip_voice_pack(pack_dir, output_root / f"{vid}.voicepack.zip")
    print("[next] 在桌宠右键菜单点击「切换音色 -> 刷新音色列表」，即可不重启热切换！")


if __name__ == "__main__":
    main()
