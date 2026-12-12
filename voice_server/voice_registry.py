#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""外置音色包扫描与解析（voices/<id>/voice.json）。

标准音色包结构：
    voices/<id>/
      voice.json          # 元数据与情绪参考音频映射
      onnx/               # 可选：Genie-TTS ONNX 9件套
      native/             # 可选：GPT-SoVITS .ckpt + .pth
      ref_audio/          # 参考音频（neutral.wav / happy.wav / sad.wav / angry.wav）
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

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

EMOTION_KEYS = ("happy", "sad", "angry", "neutral")


@dataclass
class VoicePack:
    id: str
    name: str
    root: Path
    language: str = "zh"
    version: str = ""
    onnx_dir: Path | None = None
    native_ckpt: Path | None = None
    native_pth: Path | None = None
    default_emotion: str = "neutral"
    ref_audio: dict[str, dict[str, str]] = field(default_factory=dict)
    edge_voice: str = ""
    openai_voice: str = ""
    meta: dict[str, Any] = field(default_factory=dict)

    @property
    def has_onnx(self) -> bool:
        if not self.onnx_dir or not self.onnx_dir.is_dir():
            return False
        return all((self.onnx_dir / name).is_file() for name in REQUIRED_ONNX_FILES)

    @property
    def has_native(self) -> bool:
        return bool(
            self.native_ckpt
            and self.native_ckpt.is_file()
            and self.native_pth
            and self.native_pth.is_file()
        )

    def resolve_ref(self, emotion: str | None = None) -> tuple[str, str]:
        """返回 (ref_audio_abs_path, prompt_text)；找不到时按默认情绪与任意可用项兜底。"""
        candidates = []
        if emotion:
            candidates.append(emotion)
        if self.default_emotion:
            candidates.append(self.default_emotion)
        candidates.extend(["neutral", "happy", "sad", "angry"])
        candidates.extend(self.ref_audio.keys())

        seen = set()
        for key in candidates:
            if key in seen:
                continue
            seen.add(key)
            entry = self.ref_audio.get(key)
            if not entry:
                continue
            p = entry.get("path", "")
            if p and Path(p).is_file():
                return p, entry.get("prompt_text", "")
        return "", ""

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "language": self.language,
            "version": self.version,
            "has_onnx": self.has_onnx,
            "has_native": self.has_native,
            "default_emotion": self.default_emotion,
            "ref_audio": self.ref_audio,
            "edge_voice": self.edge_voice,
            "openai_voice": self.openai_voice,
        }


def _resolve_inside(base: Path, raw: str) -> Path | None:
    val = str(raw or "").strip()
    if not val:
        return None
    p = Path(val).expanduser()
    return p.resolve() if p.is_absolute() else (base / p).resolve()


def load_voice_pack(folder: Path) -> VoicePack | None:
    """从单个音色目录读取 VoicePack；无 voice.json 时也尽力自动探测 onnx/ 与 ref_audio/。"""
    if not folder.is_dir():
        return None
    vid = folder.name
    if vid.startswith("_") or vid.startswith("."):
        return None

    meta_path = folder / "voice.json"
    meta: dict[str, Any] = {}
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8")) or {}
        except (OSError, ValueError) as exc:
            print(f"[voices] 读取 {meta_path} 失败，已跳过: {exc}")
            return None

    onnx_dir = _resolve_inside(folder, meta.get("onnx_dir") or "onnx")

    native_cfg = meta.get("native_weights") or {}
    ckpt = _resolve_inside(folder, native_cfg.get("ckpt", ""))
    pth = _resolve_inside(folder, native_cfg.get("pth", ""))
    if (not ckpt or not pth) and (folder / "native").is_dir():
        if not ckpt:
            ckpts = sorted((folder / "native").glob("*.ckpt"))
            ckpt = ckpts[0].resolve() if ckpts else None
        if not pth:
            pths = sorted((folder / "native").glob("*.pth"))
            pth = pths[0].resolve() if pths else None

    ref_audio: dict[str, dict[str, str]] = {}
    raw_refs = meta.get("ref_audio")
    if isinstance(raw_refs, dict):
        for key, entry in raw_refs.items():
            if not isinstance(entry, dict):
                continue
            resolved = _resolve_inside(folder, entry.get("path", ""))
            if resolved:
                ref_audio[str(key)] = {
                    "path": str(resolved),
                    "prompt_text": str(entry.get("prompt_text") or "").strip(),
                }

    # 自动补充目录内存在的标准情绪参考音频（若 voice.json 未列全）
    ref_dir = folder / "ref_audio"
    if ref_dir.is_dir():
        default_prompt = str(meta.get("prompt_text") or "").strip()
        for key in EMOTION_KEYS:
            if key in ref_audio:
                continue
            for cand in (f"{key}.wav", f"{vid}_{key}.wav", f"{vid}.wav" if key == "neutral" else ""):
                if not cand:
                    continue
                p = (ref_dir / cand).resolve()
                if p.is_file():
                    ref_audio[key] = {"path": str(p), "prompt_text": default_prompt}
                    break

    pack = VoicePack(
        id=str(meta.get("id") or vid).strip() or vid,
        name=str(meta.get("name") or vid).strip() or vid,
        root=folder.resolve(),
        language=str(meta.get("language") or "zh").strip() or "zh",
        version=str(meta.get("version") or "").strip(),
        onnx_dir=onnx_dir if onnx_dir and onnx_dir.is_dir() else None,
        native_ckpt=ckpt if ckpt and ckpt.is_file() else None,
        native_pth=pth if pth and pth.is_file() else None,
        default_emotion=str(meta.get("default_emotion") or "neutral").strip() or "neutral",
        ref_audio=ref_audio,
        edge_voice=str(meta.get("edge_voice") or "").strip(),
        openai_voice=str(meta.get("openai_voice") or "").strip(),
        meta=meta,
    )

    # 没有任何语音资产且没有 voice.json 的空目录忽略
    if not meta_path.is_file() and not pack.has_onnx and not pack.has_native and not pack.ref_audio:
        return None
    return pack


class VoiceRegistry:
    """扫描并管理一个或多个 voices 目录下的全部音色包。"""

    def __init__(self, roots: list[Path]):
        self.roots = [r.resolve() for r in roots if r]
        self._packs: dict[str, VoicePack] = {}
        self.refresh()

    def refresh(self) -> dict[str, VoicePack]:
        found: dict[str, VoicePack] = {}
        for root in self.roots:
            if not root.is_dir():
                continue
            for child in sorted(root.iterdir(), key=lambda p: p.name.lower()):
                pack = load_voice_pack(child)
                if pack and pack.id not in found:
                    found[pack.id] = pack
        self._packs = found
        return found

    def list_packs(self) -> list[VoicePack]:
        return list(self._packs.values())

    def get(self, voice_id: str) -> VoicePack | None:
        if not voice_id:
            return None
        return self._packs.get(voice_id)

    def default_voice_id(self, preferred: str = "") -> str:
        if preferred and preferred in self._packs:
            return preferred
        for pack in self._packs.values():
            if pack.has_onnx or pack.has_native:
                return pack.id
        if self._packs:
            return next(iter(self._packs.keys()))
        return preferred or "siren"


def default_voice_roots(repo_root: Path) -> list[Path]:
    roots: list[Path] = []
    env_dir = os.environ.get("SIREN_VOICES_DIR", "").strip()
    if env_dir:
        roots.append(Path(env_dir).expanduser())
    roots.append(repo_root / "voices")
    return roots
