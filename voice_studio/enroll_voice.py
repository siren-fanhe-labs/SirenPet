#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""声纹注册：录 3~5 段 16kHz 单声道音频，提取声纹向量后求平均并保存。

运行：
    conda activate sirenpet
    python voice_studio/enroll_voice.py

默认录 3 段，每段 4 秒；也可以自定义：
    python enroll_voice.py --segments 4 --seconds 5

保存位置来自 config/config.json 的 voiceprint.my_voice_path。
"""

import argparse
import json
import os
import sys
import time

import numpy as np
import sherpa_onnx
import sounddevice as sd

# Windows 控制台可能是 GBK；避免任何非 GBK 字符让脚本崩溃。
for _stream in (sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(errors="replace")
        except Exception:
            pass

if getattr(sys, "frozen", False):
    # PyInstaller onefile/onedir：模型在 sys._MEIPASS/py_scripts/models，
    # 输出默认写到 exe 同级，避免写进临时解压目录（退出即丢失）。
    _MEIPASS = os.path.abspath(getattr(sys, "_MEIPASS", os.path.dirname(sys.executable)))
    HERE = os.path.join(_MEIPASS, "py_scripts")
    PROJECT_ROOT = _MEIPASS
    EXE_ROOT = os.path.dirname(os.path.abspath(sys.executable))
else:
    HERE = os.path.dirname(os.path.abspath(__file__))
    PROJECT_ROOT = os.path.dirname(HERE)
    EXE_ROOT = PROJECT_ROOT

DEFAULT_MODEL_REL = (
    "models/kws_asr/voiceprint/"
    "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
)
DEFAULT_VOICE_REL = "models/kws_asr/voiceprint/my_voice.npy"

# 默认核心语句：完整成句、语速自然、覆盖常用元音/辅音，逐段朗读即可。
DEFAULT_SENTENCES = (
    "从今天开始，我就是你的主人，请你记住我的声音。",
    "早上好呀，今天天气不错，我们出去走一走吧。",
    "我有点累了，想找个安静的地方休息一会儿，可以吗？",
    "谢谢你一直陪着我，不管发生什么，我都会记得你的。",
    "晚饭想吃点什么呢？随便说说就好，我都听你的。",
)


def find_config_path():
    """按优先级查找 config.json：环境变量 -> exe 同级/数据目录 -> 项目根目录。"""
    env = os.environ.get("SIREN_CONFIG_PATH")
    if env and os.path.isfile(env):
        return env
    candidates = []
    if getattr(sys, "frozen", False):
        candidates += [
            os.path.join(EXE_ROOT, "SirenPetData", "config", "config.json"),
            os.path.join(EXE_ROOT, "config", "config.json"),
            os.path.join(EXE_ROOT, "resources", "config", "config.json"),
            os.path.join(os.path.dirname(EXE_ROOT), "SirenPetData", "config", "config.json"),
            os.path.join(os.path.dirname(EXE_ROOT), "config", "config.json"),
        ]
    candidates.append(os.path.join(PROJECT_ROOT, "config", "config.json"))
    for path in candidates:
        if os.path.isfile(path):
            return path
    return candidates[-1]


CONFIG_PATH = find_config_path()

SAMPLE_RATE = 16000
CHANNELS = 1


def resolve_path(value):
    """config 里的相对路径按外置 resources / 项目根目录解析。"""
    if not value:
        return ""
    if os.path.isabs(value):
        return value
    env_models = os.environ.get("SIREN_KWS_MODELS_DIR", "").strip()
    candidates = []
    if env_models:
        candidates.append(os.path.join(env_models, "voiceprint", os.path.basename(value)))
    candidates += [
        os.path.join(EXE_ROOT, "resources", value),
        os.path.join(EXE_ROOT, "resources", "models", "kws_asr", "voiceprint", os.path.basename(value)),
        os.path.join(EXE_ROOT, value),
        os.path.join(PROJECT_ROOT, value),
    ]
    for p in candidates:
        if os.path.isfile(p):
            return p
    return candidates[0]


def load_config():
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError) as exc:
        print(f"[warn] 读取 config.json 失败（{exc}），改用默认设置")
        return {}


def get_enroll_sentences(config):
    """核心语句优先取 config.voiceprint.enroll_sentences，否则用内置默认语句。"""
    vp = (config or {}).get("voiceprint") or {}
    raw = vp.get("enroll_sentences")
    if isinstance(raw, list):
        cleaned = [str(item).strip() for item in raw if str(item).strip()]
        if cleaned:
            return cleaned
    return list(DEFAULT_SENTENCES)


def resolve_output_path(explicit, config):
    """决定 my_voice.npy 的保存位置：--out > config 绝对路径 > 持久数据根 / 项目根目录。

    打包版统一写到持久数据根（<SirenPetData>/my_voice.npy），与 KWS 的读取位置一致，
    即使首次在启动桌宠前运行 siren_enroll.exe 也能落到正确目录。
    """
    if explicit:
        return os.path.abspath(os.path.expanduser(explicit))
    vp = config.get("voiceprint") or {}
    configured = vp.get("my_voice_path") or DEFAULT_VOICE_REL
    if os.path.isabs(configured):
        return configured
    if getattr(sys, "frozen", False):
        if os.path.isfile(CONFIG_PATH):
            data_root = os.path.dirname(os.path.dirname(CONFIG_PATH))
        else:
            data_root = os.path.join(EXE_ROOT, "SirenPetData")
        return os.path.join(data_root, os.path.basename(configured))
    return os.path.join(PROJECT_ROOT, configured)


def trim_silence(samples, threshold=0.01, pad=0.1):
    """去掉首尾静音，保留 0.1 秒余量，让声纹更集中在说话内容上。"""
    idx = np.flatnonzero(np.abs(samples) > threshold)
    if idx.size == 0:
        return samples
    pad_samples = int(pad * SAMPLE_RATE)
    start = max(0, idx[0] - pad_samples)
    end = min(samples.size, idx[-1] + pad_samples)
    return samples[start:end]


def build_extractor(model_path):
    if not os.path.isfile(model_path):
        sys.exit(f"[错误] 找不到声纹模型：{model_path}")
    config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=model_path,
        num_threads=1,
        debug=False,
        provider="cpu",
    )
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
    print(f"[voiceprint] model={os.path.basename(model_path)} dim={extractor.dim}")
    return extractor


def extract_embedding(extractor, samples):
    samples = trim_silence(np.asarray(samples, dtype=np.float32))
    if samples.size < SAMPLE_RATE * 0.3:
        raise RuntimeError("有效语音太短（少于 0.3 秒）")

    stream = extractor.create_stream()
    stream.accept_waveform(SAMPLE_RATE, samples)
    stream.input_finished()
    if not extractor.is_ready(stream):
        raise RuntimeError("音频无效，无法提取声纹")

    emb = np.asarray(extractor.compute(stream), dtype=np.float32).reshape(-1)
    norm = np.linalg.norm(emb)
    if norm <= 1e-8:
        raise RuntimeError("提取到的声纹向量为空")
    return emb / norm


def record(seconds):
    frames = int(round(seconds * SAMPLE_RATE))
    audio = sd.rec(frames, samplerate=SAMPLE_RATE, channels=CHANNELS, dtype="float32")
    sd.wait()
    return audio[:, 0].astype(np.float32)


def main():
    config = load_config()
    vp = config.get("voiceprint") or {}
    sentences = get_enroll_sentences(config)
    default_segments = min(5, max(3, len(sentences)))

    parser = argparse.ArgumentParser(description="注册赛莲的声纹")
    parser.add_argument("--segments", type=int, default=default_segments, help="录音段数（3~5）")
    parser.add_argument("--seconds", type=float, default=4.0, help="每段时长（3~5 秒）")
    parser.add_argument(
        "--out", default="", help="声纹输出路径（默认按 config；打包版默认存到 SirenPetData 数据目录）"
    )
    args = parser.parse_args()

    if not 3 <= args.segments <= 5:
        sys.exit("[错误] 录音段数需要在 3~5 之间")
    if not 3.0 <= args.seconds <= 5.0:
        sys.exit("[错误] 每段时长需要在 3~5 秒之间")

    model_path = resolve_path(vp.get("model_path") or DEFAULT_MODEL_REL)
    out_path = resolve_output_path(args.out, config)

    extractor = build_extractor(model_path)

    try:
        device = sd.query_devices(kind="input")
        print(f"[mic] 输入设备：{device['name']}")
    except Exception as exc:  # noqa: BLE001
        sys.exit(f"[错误] 找不到输入设备：{exc}")

    print(
        f"[enroll] 共录 {args.segments} 段，每段 {args.seconds:.1f} 秒。"
        "请照着核心语句自然地念，语速和平时说话保持一致。"
    )
    print("[enroll] 核心语句：")
    for idx, text in enumerate(sentences[: args.segments]):
        print(f"  {idx + 1}. {text}")

    embeddings = []
    for i in range(args.segments):
        text = sentences[i % len(sentences)]
        try:
            input(f"\n第 {i + 1}/{args.segments} 段：请朗读 ->「{text}」\n准备好后按回车开始……")
        except EOFError:
            print(f"\n第 {i + 1}/{args.segments} 段：请朗读 ->「{text}」")
        for n in (3, 2, 1):
            print(f"  {n} 秒后开始录音……")
            time.sleep(1)
        print("  [MIC] 录音中，请说话……")
        samples = record(args.seconds)
        print("  [OK] 本段录制完成")

        try:
            emb = extract_embedding(extractor, samples)
        except Exception as exc:  # noqa: BLE001
            sys.exit(f"[错误] 第 {i + 1} 段提取声纹失败：{exc}")
        embeddings.append(emb)

    stack = np.stack(embeddings, axis=0)
    mean = np.mean(stack, axis=0)
    norm = np.linalg.norm(mean)
    if norm <= 1e-8:
        sys.exit("[错误] 平均声纹为空，请重新录制")
    mean = mean / norm

    # 质量自检：每段与平均声纹的余弦相似度，偏离过大说明该段录音环境/音量不一致
    scores = stack @ mean
    print("[quality] 各段相似度：" + ", ".join(f"{s:.3f}" for s in scores))
    low = [i + 1 for i, s in enumerate(scores) if s < 0.5]
    if low:
        print(
            f"[warn] 第 {low} 段与整体差异较大，建议在安静环境、用同一麦克风、"
            "保持相近音量和语速重录。"
        )

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    np.save(out_path, mean.astype(np.float32))

    print("声纹注册成功")
    print(f"[save] {out_path}")
    print(f"[save] dim={mean.shape[0]}")
    if getattr(sys, "frozen", False):
        print(
            "[提示] 声纹已保存到持久目录，运行中的桌宠会自动热重载（或重启桌宠后生效），无需重新打包。"
        )
        try:
            input("\n按回车键退出……")
        except EOFError:
            pass


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n[exit] 已取消注册")
        sys.exit(1)
