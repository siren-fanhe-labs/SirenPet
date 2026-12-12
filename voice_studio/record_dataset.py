#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""快速音频录制与自动切分工具（支持 4 情绪参考音频录制 + 训练集干声切分）。

两种模式：
1. 参考音频模式（直接生成 voices/<id>/ref_audio/ 与 ref_manifest.json）：
     python voice_studio/record_dataset.py --mode ref --out dataset/my_voice/ref_audio

2. 训练集切分模式（从长录音或麦克风录音按静音自动切成 3~10 秒切片并生成 .list）：
     python voice_studio/record_dataset.py --mode dataset --name my_voice --input-wav raw.wav
     python voice_studio/record_dataset.py --mode dataset --name my_voice --seconds 30
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import wave
from pathlib import Path
from typing import Iterable

import numpy as np

for _stream in (sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(errors="replace")
        except Exception:
            pass

TARGET_SR = 32000

DEFAULT_REF_SCRIPTS = {
    "neutral": "今天的风很轻呢，有什么事情都可以慢慢和我说哦。",
    "happy": "太好啦，能一直这样陪在身边，心里暖暖的呀！",
    "sad": "有点担心呢……如果累了的话，稍微休息一下好不好？",
    "angry": "真是的，怎么又不好好照顾自己呀，这可不行哦！",
}


def read_wav_mono(path: Path) -> tuple[np.ndarray, int]:
    """读取 16-bit PCM WAV 并转为 [-1, 1] float32 单声道数组。"""
    with wave.open(str(path), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sr = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)

    if sampwidth != 2:
        raise ValueError(f"仅支持 16-bit PCM WAV（当前 sampwidth={sampwidth}）: {path}")

    data = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    return data, sr


def resample_linear(samples: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    """轻量线性重采样（零额外依赖），统一输出 32kHz。"""
    if src_sr == dst_sr or samples.size == 0:
        return samples.astype(np.float32)
    duration = samples.size / float(src_sr)
    dst_len = max(1, int(round(duration * dst_sr)))
    x_old = np.linspace(0.0, 1.0, samples.size, endpoint=False)
    x_new = np.linspace(0.0, 1.0, dst_len, endpoint=False)
    return np.interp(x_new, x_old, samples).astype(np.float32)


def write_wav_mono(path: Path, samples: np.ndarray, sample_rate: int = TARGET_SR) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(samples, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype("<i2").tobytes()
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)


def trim_silence(
    samples: np.ndarray,
    sample_rate: int = TARGET_SR,
    threshold: float = 0.012,
    pad_sec: float = 0.12,
) -> np.ndarray:
    idx = np.flatnonzero(np.abs(samples) > threshold)
    if idx.size == 0:
        return samples
    pad = int(pad_sec * sample_rate)
    start = max(0, int(idx[0]) - pad)
    end = min(samples.size, int(idx[-1]) + pad)
    return samples[start:end]


def slice_by_silence(
    samples: np.ndarray,
    sample_rate: int = TARGET_SR,
    rms_threshold: float = 0.015,
    min_silence_sec: float = 0.45,
    min_clip_sec: float = 1.5,
    max_clip_sec: float = 10.0,
    pad_sec: float = 0.1,
) -> list[np.ndarray]:
    """按短时能量（RMS）自动切分长音频为适合 GPT-SoVITS 训练的 1.5~10s 语音段。"""
    if samples.size == 0:
        return []

    frame_len = max(1, int(0.02 * sample_rate))  # 20ms 帧
    n_frames = samples.size // frame_len
    if n_frames == 0:
        return []

    frames = samples[: n_frames * frame_len].reshape(n_frames, frame_len)
    rms = np.sqrt(np.mean(frames * frames, axis=1))
    voiced = rms >= rms_threshold

    min_sil_frames = max(1, int(round(min_silence_sec / 0.02)))
    segments: list[tuple[int, int]] = []
    in_seg = False
    seg_start = 0
    sil_run = 0

    for i, is_v in enumerate(voiced):
        if is_v:
            if not in_seg:
                in_seg = True
                seg_start = i
            sil_run = 0
        elif in_seg:
            sil_run += 1
            if sil_run >= min_sil_frames:
                seg_end = i - sil_run + 1
                segments.append((seg_start, seg_end))
                in_seg = False
                sil_run = 0
    if in_seg:
        segments.append((seg_start, n_frames))

    pad = int(pad_sec * sample_rate)
    min_samples = int(min_clip_sec * sample_rate)
    max_samples = int(max_clip_sec * sample_rate)

    clips: list[np.ndarray] = []
    for f0, f1 in segments:
        s0 = max(0, f0 * frame_len - pad)
        s1 = min(samples.size, f1 * frame_len + pad)
        chunk = samples[s0:s1]
        if chunk.size < min_samples:
            continue
        # 超过 max_clip_sec 的超长段落按固定上限平滑拆分
        for offset in range(0, chunk.size, max_samples):
            sub = chunk[offset : offset + max_samples]
            if sub.size >= min_samples:
                clips.append(sub.astype(np.float32))
    return clips


def record_mic(seconds: float, sample_rate: int = TARGET_SR) -> np.ndarray:
    try:
        import sounddevice as sd
    except ImportError as exc:
        raise SystemExit("[错误] 麦克风录音需要 sounddevice，请先运行: pip install sounddevice") from exc

    frames = int(round(seconds * sample_rate))
    audio = sd.rec(frames, samplerate=sample_rate, channels=1, dtype="float32")
    sd.wait()
    return audio[:, 0].astype(np.float32)


def write_gsv_list(
    list_path: Path,
    wav_paths: Iterable[Path],
    speaker: str,
    language: str = "ZH",
    transcripts: dict[str, str] | None = None,
) -> int:
    """写出 GPT-SoVITS 标准标注清单：wav_path|speaker|language|text"""
    lines: list[str] = []
    for wp in wav_paths:
        text = (transcripts or {}).get(wp.name, "").strip()
        lines.append(f"{wp.resolve()}|{speaker}|{language.upper()}|{text}")
    list_path.parent.mkdir(parents=True, exist_ok=True)
    list_path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    return len(lines)


def run_ref_mode(out_dir: Path, seconds: float) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, dict[str, str]] = {}
    print(f"[ref] 将依次录制 4 条情绪参考音频（每条 {seconds:.1f} 秒，32kHz 单声道）")
    print(f"[ref] 输出目录：{out_dir.resolve()}")

    for emo, script in DEFAULT_REF_SCRIPTS.items():
        print(f"\n[{emo}] 请用「{emo}」语气朗读：{script}")
        try:
            input("准备好后按回车开始倒计时……")
        except EOFError:
            pass
        for n in (3, 2, 1):
            print(f"  {n}...")
            time.sleep(1)
        print("  [MIC] 录音中……")
        raw = record_mic(seconds, TARGET_SR)
        trimmed = trim_silence(raw, TARGET_SR)
        wav_path = out_dir / f"{emo}.wav"
        write_wav_mono(wav_path, trimmed, TARGET_SR)
        dur = trimmed.size / TARGET_SR
        print(f"  [OK] 已保存 {wav_path.name} ({dur:.2f}s)")
        manifest[emo] = {"path": wav_path.name, "prompt_text": script}

    manifest_path = out_dir / "ref_manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\n[done] 参考音频与清单已生成：{manifest_path}")
    print("[next] 打包音色时传 --ref-dir 指向该目录即可自动写入 voice.json。")


def run_dataset_mode(
    out_dir: Path,
    speaker: str,
    language: str,
    input_wav: Path | None,
    seconds: float,
    rms_threshold: float,
) -> None:
    if input_wav:
        if not input_wav.is_file():
            sys.exit(f"[错误] 找不到输入音频: {input_wav}")
        samples, sr = read_wav_mono(input_wav)
        if sr != TARGET_SR:
            print(f"[slice] 重采样 {sr}Hz -> {TARGET_SR}Hz")
            samples = resample_linear(samples, sr, TARGET_SR)
    else:
        print(f"[record] 即将录制 {seconds:.1f} 秒训练集干声，请在安静环境自然朗读……")
        for n in (3, 2, 1):
            print(f"  {n}...")
            time.sleep(1)
        print("  [MIC] 录音中……")
        samples = record_mic(seconds, TARGET_SR)
        raw_out = out_dir / f"{speaker}_raw.wav"
        write_wav_mono(raw_out, samples, TARGET_SR)
        print(f"  [OK] 原始录音已保存：{raw_out}")

    clips = slice_by_silence(samples, TARGET_SR, rms_threshold=rms_threshold)
    wav_dir = out_dir / "wavs"
    wav_paths: list[Path] = []
    for idx, clip in enumerate(clips, start=1):
        p = wav_dir / f"{speaker}_{idx:04d}.wav"
        write_wav_mono(p, clip, TARGET_SR)
        wav_paths.append(p)

    list_path = out_dir / f"{speaker}.list"
    count = write_gsv_list(list_path, wav_paths, speaker=speaker, language=language)
    total_dur = sum(c.size for c in clips) / TARGET_SR
    print(f"[done] 切分完成：{count} 条有效语音（总计 {total_dur:.1f}s）")
    print(f"[save] wav 目录 : {wav_dir.resolve()}")
    print(f"[save] 标注清单 : {list_path.resolve()}")
    print("[next] 用 GPT-SoVITS WebUI（或 voice_studio/train_launcher.py --webui）执行 ASR 标注与训练。")


def main() -> None:
    parser = argparse.ArgumentParser(description="SirenPet 快速录音与训练集切分工具")
    parser.add_argument("--mode", choices=("ref", "dataset"), default="dataset", help="ref=录4情绪参考音频; dataset=录/切训练集")
    parser.add_argument("--name", default="my_voice", help="说话人/数据集名称")
    parser.add_argument("--out", default="", help="输出目录（默认 dataset/<name>）")
    parser.add_argument("--input-wav", default="", help="dataset 模式：直接切分已有 WAV，不走麦克风")
    parser.add_argument("--seconds", type=float, default=6.0, help="麦克风录音时长（ref 默认 6s，dataset 建议 30~120s）")
    parser.add_argument("--lang", default="ZH", help="标注清单语言代码（ZH / JA / EN）")
    parser.add_argument("--rms-threshold", type=float, default=0.015, help="静音切分能量阈值")
    args = parser.parse_args()

    out_dir = Path(args.out).expanduser() if args.out else Path("dataset") / args.name
    if args.mode == "ref":
        run_ref_mode(out_dir, max(3.0, args.seconds))
    else:
        in_wav = Path(args.input_wav).expanduser().resolve() if args.input_wav else None
        run_dataset_mode(out_dir, args.name, args.lang, in_wav, max(3.0, args.seconds), args.rms_threshold)


if __name__ == "__main__":
    main()
