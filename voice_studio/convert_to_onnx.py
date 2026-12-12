#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把 GPT-SoVITS V2 / V2ProPlus 模型转换成 Genie-TTS 的 ONNX 格式。

默认输入：
    tts_engine/GPT_SoVITS/pretrained_models/siren_voice_v2/
默认输出：
    tts_engine/onnx_models/

注意：
- Genie-TTS 只支持 GPT-SoVITS V2 / V2ProPlus；V3/V4 不支持。
- 当前 siren 模型实际是 v2ProPlus（pth config 里的 version）。
- 当前 pth 前面有 2 字节 GPT-SoVITS 自定义前缀，Genie 的 loader 会自动处理，
  不要手动修改原文件。
- 转换需要 PyTorch；推理阶段不需要 torch。
- 转换失败时 Genie 会删除输出目录，所以本脚本先转到临时目录，成功后再替换。
"""

import argparse
import gc
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT_ROOT = HERE.parent

_PRETRAINED_MODELS = PROJECT_ROOT / "tts_engine" / "GPT_SoVITS" / "pretrained_models"
DEFAULT_MODEL_DIR = (
    _PRETRAINED_MODELS / "siren_voice_model"
    if (_PRETRAINED_MODELS / "siren_voice_model").is_dir()
    else _PRETRAINED_MODELS / "siren_voice_v2"
)
DEFAULT_OUTPUT_DIR = PROJECT_ROOT / "tts_engine" / "onnx_models"

# 与 genie_tts.Internal.check_onnx_model_dir 保持一致。
# 注意：vits_fp32.bin / prompt_encoder_fp32.bin 只是可选的 fp16->fp32 还原产物，
# Genie 转换器本身不会生成，推理也不需要。
REQUIRED_OUTPUTS = [
    "t2s_encoder_fp32.onnx",
    "t2s_encoder_fp32.bin",
    "t2s_first_stage_decoder_fp32.onnx",
    "t2s_shared_fp16.bin",
    "t2s_stage_decoder_fp32.onnx",
    "vits_fp32.onnx",
    "vits_fp16.bin",
    "prompt_encoder_fp32.onnx",
    "prompt_encoder_fp16.bin",
]


def human_size(num: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024:
            return f"{num:.1f}{unit}"
        num /= 1024
    return f"{num:.1f}TB"


def find_one(folder: Path, pattern: str, label: str) -> Path:
    hits = sorted(folder.glob(pattern))
    if not hits:
        sys.exit(f"[错误] {folder} 下找不到 {label}（{pattern}）")
    if len(hits) > 1:
        print(f"[错误] {label} 匹配到多个文件：")
        for hit in hits:
            print("  -", hit.name)
        sys.exit("请用 --ckpt / --pth 明确指定其中一个。")
    return hits[0]


def read_sovits_version(pth_path: Path):
    """尽力读取 pth 里的 config.version；失败不影响转换。"""
    try:
        from genie_tts.Converter.load_state_dict import load_sovits_model

        state = load_sovits_model(str(pth_path))
        config = state.get("config") if isinstance(state, dict) else None
        version = None
        if config is not None:
            version = getattr(config, "version", None)
            if not version and hasattr(config, "get"):
                version = config.get("version")
            if not version:
                model_config = getattr(config, "model", None)
                if model_config is None and hasattr(config, "get"):
                    model_config = config.get("model")
                if isinstance(model_config, dict):
                    version = model_config.get("version")
        del state
        gc.collect()
        return str(version).lower() if version else None
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] 读取 pth 版本失败（可忽略）: {exc}")
        return None


def check_output_dir(output_dir: Path, force: bool) -> None:
    """转换前只校验是否允许覆盖，绝不提前挪走已有模型。"""
    if output_dir.exists() and output_dir.is_dir() and any(output_dir.iterdir()) and not force:
        sys.exit(
            f"[错误] 输出目录非空: {output_dir}\n"
            "请先备份/清空，或者加 --force 让脚本自动重命名备份。"
        )


def commit_output_dir(tmp_dir: Path, output_dir: Path, force: bool) -> None:
    """转换并校验全部产物成功后，再备份旧目录并原子替换。"""
    if output_dir.exists():
        if output_dir.is_dir() and any(output_dir.iterdir()):
            if not force:
                sys.exit(f"[错误] 输出目录非空: {output_dir}")
            backup = output_dir.with_name(
                f"{output_dir.name}.bak-{time.strftime('%Y%m%d-%H%M%S')}"
            )
            output_dir.rename(backup)
            print(f"[backup] 旧模型已备份到: {backup}")
        elif output_dir.is_dir():
            output_dir.rmdir()
        else:
            output_dir.unlink()
    tmp_dir.rename(output_dir)


def main() -> None:
    parser = argparse.ArgumentParser(description="GPT-SoVITS -> Genie-TTS ONNX 转换")
    parser.add_argument("--model-dir", default=str(DEFAULT_MODEL_DIR), help="模型文件夹")
    parser.add_argument("--output-dir", default=str(DEFAULT_OUTPUT_DIR), help="ONNX 输出目录")
    parser.add_argument("--ckpt", default="", help="显式指定 GPT .ckpt")
    parser.add_argument("--pth", default="", help="显式指定 SoVITS .pth")
    parser.add_argument("--force", action="store_true", help="输出目录非空时自动备份旧模型")
    parser.add_argument(
        "--check-only",
        action="store_true",
        help="只校验权重文件与版本，不执行转换",
    )
    args = parser.parse_args()

    model_dir = Path(args.model_dir).expanduser().resolve()
    output_dir = Path(args.output_dir).expanduser().resolve()

    if not model_dir.is_dir():
        sys.exit(f"[错误] 模型目录不存在: {model_dir}")

    ckpt = (
        Path(args.ckpt).expanduser().resolve()
        if args.ckpt
        else find_one(model_dir, "*.ckpt", ".ckpt")
    )
    pth = (
        Path(args.pth).expanduser().resolve()
        if args.pth
        else find_one(model_dir, "*.pth", ".pth")
    )

    if not ckpt.is_file():
        sys.exit(f"[错误] 找不到 ckpt: {ckpt}")
    if not pth.is_file():
        sys.exit(f"[错误] 找不到 pth: {pth}")

    print(f"[input] ckpt : {ckpt}")
    print(f"[input] pth  : {pth}")
    print(f"[input] 大小 : ckpt={human_size(ckpt.stat().st_size)}, pth={human_size(pth.stat().st_size)}")
    print(f"[input] output: {output_dir}")

    with pth.open("rb") as handle:
        pth_head = handle.read(2)
    if pth_head != b"PK":
        print("[info] pth 带 GPT-SoVITS 自定义前缀；Genie 会自动处理，不改原文件。")

    # Genie 通过 pth 大小判断 v2 / v2ProPlus；这里同时打印真实 config 版本。
    size_variant = "v2ProPlus" if pth.stat().st_size > 150 * 1024 * 1024 else "v2"
    print(f"[info] 按 pth 大小判断: {size_variant}（Genie 只支持 V2 / V2ProPlus）")

    if args.check_only:
        version = read_sovits_version(pth)
        print(f"VERSION={version or ''}")
        if version and version not in ("v2", "v2proplus"):
            print(f"[check] 不支持：{version}（Genie 仅支持 V2 / V2ProPlus）")
            sys.exit(2)
        print(f"[check] 权重可用于转换（按大小判断为 {size_variant}）")
        return

    try:
        import torch
    except ImportError:
        sys.exit(
            "[错误] 转换需要 PyTorch，但当前环境没有安装 torch。\n"
            "建议开一个临时转换环境，避免污染推理环境：\n"
            "  conda create -n genie_convert python=3.11 -y\n"
            "  conda activate genie_convert\n"
            "  pip install genie-tts torch -i https://pypi.tuna.tsinghua.edu.cn/simple\n"
            "  python py_scripts/convert_to_onnx.py\n"
            "  conda env remove -n genie_convert"
        )
    print(f"[torch] {torch.__version__}")

    # genie_tts 在 import 时会检查 GenieData；缺失时会 input() 询问，脚本会卡住。
    # 这里提前检查并给出明确指令。
    data_dir = Path(
        os.environ.get("GENIE_DATA_DIR", str(PROJECT_ROOT / "GenieData"))
    ).expanduser()
    data_dir = (PROJECT_ROOT / data_dir).resolve() if not data_dir.is_absolute() else data_dir.resolve()
    os.environ["GENIE_DATA_DIR"] = str(data_dir)
    if not data_dir.is_dir():
        sys.exit(
            f"[错误] 找不到 GenieData: {data_dir}\n"
            "请先在项目根目录运行一次（会提示是否下载，回答 y）：\n"
            "  python -c \"import genie_tts as g; g.download_genie_data()\"\n"
            "下载完成后再重跑本脚本。"
        )

    try:
        import genie_tts as genie
    except ImportError:
        sys.exit(
            "[错误] 缺少 genie-tts。请先安装：\n"
            "  pip install genie-tts onnxruntime==1.22.1 -i https://pypi.tuna.tsinghua.edu.cn/simple"
        )

    version = read_sovits_version(pth)
    if version:
        print(f"[info] pth config version: {version}")
        if version not in ("v2", "v2proplus"):
            sys.exit(f"[错误] Genie 只支持 V2 / V2ProPlus，当前模型是 {version}，无法转换。")

    # Genie 转换器的 Cache 目录按 cwd 计算，固定在项目根目录，转换完它会自行清理。
    os.chdir(PROJECT_ROOT)

    check_output_dir(output_dir, args.force)
    output_dir.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(
        tempfile.mkdtemp(prefix=f"{output_dir.name}_", dir=str(output_dir.parent))
    )

    try:
        print("[convert] 开始转换，第一次可能需要几分钟……")
        genie.convert_to_onnx(
            torch_ckpt_path=str(ckpt),
            torch_pth_path=str(pth),
            output_dir=str(tmp_dir),
        )

        missing = [name for name in REQUIRED_OUTPUTS if not (tmp_dir / name).is_file()]
        if missing:
            print("[错误] 转换没有生成完整文件，缺少：")
            for name in missing:
                print("  -", name)
            sys.exit(1)

        # 确认全部 ONNX 产物齐全后，再备份旧目录并替换。
        commit_output_dir(tmp_dir, output_dir, args.force)
    except SystemExit:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
    except Exception as exc:  # noqa: BLE001
        print(f"[错误] 转换失败: {exc}")
        shutil.rmtree(tmp_dir, ignore_errors=True)
        sys.exit(1)

    print("\n[convert] 完成，输出文件：")
    total = 0
    for path in sorted(output_dir.rglob("*")):
        if path.is_file():
            size = path.stat().st_size
            total += size
            print(f"  {human_size(size):>10}  {path.relative_to(output_dir)}")
    print(f"\n[convert] 总计: {human_size(total)}")
    print(f"[convert] 输出目录: {output_dir}")
    print("[next] 启动服务：python tts_engine/genie_api.py")


if __name__ == "__main__":
    main()
