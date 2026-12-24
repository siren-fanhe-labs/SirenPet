#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""TTS 固定台词内容指纹磁盘缓存（支持换角色 / 改台词 / 替换参考音频自动失效）。"""

from __future__ import annotations

import hashlib
import json
import os
import struct
from pathlib import Path
from typing import Any

from voice_registry import VoicePack

CACHE_SCHEMA_VERSION = "v1"
DEFAULT_MAX_ENTRIES = 64
# WAV 头 44 字节 + 至少 10ms（32kHz 16-bit 单声道 = 640 字节）才视为有效音频
MIN_VALID_WAV_BYTES = 44 + 640

DEFAULT_FIXED_PHRASES: tuple[tuple[str, str], ...] = (
    ("在的，王子殿下！", ""),
    ("王子殿下再见，赛莲会想你的！", ""),
    ("王子殿下是不是很忙呀？那我先不打扰您啦，需要我的时候再叫我哦~", ""),
    ("王子殿下肯定在忙，赛莲乖乖等您~", ""),
)


def _file_sig(path_str: str | Path | None) -> list[int] | None:
    if not path_str:
        return None
    try:
        st = Path(path_str).stat()
        return [int(st.st_mtime_ns), int(st.st_size)]
    except OSError:
        return None


def resolve_cache_dir(repo_root: Path, config_path: Path | None = None) -> Path:
    """解析可写缓存目录：优先环境变量 SIREN_TTS_CACHE_DIR，其次 SirenPetData/tts_cache。"""
    env_dir = os.environ.get("SIREN_TTS_CACHE_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()

    if config_path is not None:
        cfg_resolved = config_path.resolve()
        if cfg_resolved.parent.name.lower() == "config":
            data_root = cfg_resolved.parent.parent
            # 开发模式下 config/config.json 位于仓库根目录，统一落到已被 .gitignore 忽略的 SirenPetData/
            if data_root != repo_root.resolve():
                return (data_root / "tts_cache").resolve()

    return (repo_root.resolve() / "SirenPetData" / "tts_cache").resolve()


def finalize_wav_bytes(raw: bytes) -> bytes | None:
    """校验 WAV 并把流式 0xFFFFFFFF 长度头修正为精确长度；无效音频返回 None。"""
    if len(raw) < MIN_VALID_WAV_BYTES:
        return None
    if raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        return None

    # 定位 data chunk（兼容标准 44 字节头及带扩展 chunk 的 WAV）
    pos = 12
    data_len_pos = -1
    data_start = -1
    total = len(raw)
    while pos + 8 <= total:
        chunk_id = raw[pos : pos + 4]
        chunk_size = struct.unpack_from("<I", raw, pos + 4)[0]
        if chunk_id == b"data":
            data_len_pos = pos + 4
            data_start = pos + 8
            break
        if chunk_size == 0xFFFFFFFF or pos + 8 + chunk_size > total:
            return None
        pos += 8 + chunk_size + (chunk_size & 1)

    if data_len_pos < 0 or data_start < 0:
        return None
    pcm_len = total - data_start
    if pcm_len < 640:
        return None

    buf = bytearray(raw)
    struct.pack_into("<I", buf, 4, total - 8)
    struct.pack_into("<I", buf, data_len_pos, pcm_len)
    return bytes(buf)


def build_cache_key(
    *,
    provider_name: str,
    voice_id: str,
    voice_pack: VoicePack | None,
    text: str,
    text_lang: str,
    emotion: str,
    ref_audio_path: str,
    prompt_text: str,
    prompt_lang: str,
    config: dict[str, Any] | None = None,
) -> str:
    """基于引擎、音色权重指纹、参考音频指纹、台词与情绪生成确定性 SHA-256 键。"""
    tts_cfg = (config or {}).get("tts") or {}
    provider_extra: dict[str, Any] = {}
    if provider_name == "edge_tts":
        edge_cfg = tts_cfg.get("edge_tts") or {}
        provider_extra = {
            "edge_voice": (voice_pack.edge_voice if voice_pack and voice_pack.edge_voice else edge_cfg.get("voice", "")),
            "rate": edge_cfg.get("rate", "+0%"),
            "pitch": edge_cfg.get("pitch", "+0Hz"),
        }
    elif provider_name == "openai_tts":
        oa_cfg = tts_cfg.get("openai_tts") or {}
        provider_extra = {
            "base_url": oa_cfg.get("base_url", ""),
            "model": oa_cfg.get("model", ""),
            "openai_voice": (
                voice_pack.openai_voice if voice_pack and voice_pack.openai_voice else oa_cfg.get("voice", "")
            ),
        }

    voice_sig: dict[str, Any] = {}
    if voice_pack is not None:
        voice_sig["version"] = voice_pack.version
        if provider_name == "genie_onnx" and voice_pack.onnx_dir:
            voice_sig["vits"] = _file_sig(voice_pack.onnx_dir / "vits_fp32.onnx")
            voice_sig["t2s"] = _file_sig(voice_pack.onnx_dir / "t2s_stage_decoder_fp32.onnx")
        elif provider_name == "gpt_sovits":
            voice_sig["ckpt"] = _file_sig(voice_pack.native_ckpt)
            voice_sig["pth"] = _file_sig(voice_pack.native_pth)

    resolved_ref = ""
    if ref_audio_path:
        try:
            resolved_ref = str(Path(ref_audio_path).expanduser().resolve())
        except OSError:
            resolved_ref = ref_audio_path

    payload = {
        "v": CACHE_SCHEMA_VERSION,
        "provider": provider_name,
        "voice": voice_id,
        "voice_sig": voice_sig,
        "text": text.strip(),
        "text_lang": text_lang or "zh",
        "ref_path": resolved_ref,
        "ref_sig": _file_sig(resolved_ref),
        "prompt_text": prompt_text.strip(),
        "prompt_lang": prompt_lang or "zh",
        "extra": provider_extra,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def collect_fixed_phrases(config: dict[str, Any] | None) -> list[tuple[str, str]]:
    """收集需要后台预热/自动缓存的固定话术列表，返回 [(text, emotion), ...]。"""
    cfg = config or {}
    items: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()

    def _add(text: Any, emotion: Any = "") -> None:
        t = str(text or "").strip()
        e = str(emotion or "").strip()
        if not t or (t, e) in seen:
            return
        seen.add((t, e))
        items.append((t, e))

    custom = (cfg.get("dialogues") or {}).get("dialogue")
    if isinstance(custom, list):
        for row in custom:
            if isinstance(row, dict) and row.get("enabled", True):
                _add(row.get("text"), row.get("emotion"))
        return items

    tones = cfg.get("presetTones") or {}
    def tone(event: str, default: str = "") -> str:
        value = tones.get("dialogue." + event)
        return value if value in ("happy", "neutral", "sad", "angry") else default

    kws = cfg.get("kws") or {}
    _add(kws.get("wake_reply") or DEFAULT_FIXED_PHRASES[0][0], tone("wake"))
    _add(kws.get("exit_reply") or DEFAULT_FIXED_PHRASES[1][0], tone("exit"))
    timeouts = kws.get("timeout_replies")
    if not isinstance(timeouts, list) or not timeouts:
        timeouts = [text for text, _ in DEFAULT_FIXED_PHRASES[2:]]
    for index, text in enumerate(timeouts):
        _add(text, tone(f"timeout{index}"))

    vp_cfg = cfg.get("voiceprint") or {}
    if isinstance(vp_cfg, dict) and vp_cfg.get("mismatch_reply"):
        _add(vp_cfg["mismatch_reply"], tone("voiceprint_reject", vp_cfg.get("mismatch_emotion") or "angry"))
    return items


# 请求只能选择固定类别，不能指定文件系统路径。
CACHE_GROUPS = {
    "dialogue": "dialogue",
    "petting": "interaction/petting",
    "dizziness": "interaction/dizziness",
    "face": "interaction/face",
    "chest": "interaction/chest",
}


class TTSDiskCache:
    """线程/协程安全的固定话术 WAV 磁盘缓存（原子写 + LRU 数量上限）。"""

    def __init__(self, cache_dir: Path, max_entries: int = DEFAULT_MAX_ENTRIES, enabled: bool = True):
        self.cache_dir = Path(cache_dir)
        self.max_entries = max(8, int(max_entries))
        self.enabled = bool(enabled)
        self.hits = 0
        self.misses = 0

    def _path_for(self, key: str, group: str, *, migrate: bool = False) -> Path:
        folder = CACHE_GROUPS.get(group, "dialogue")
        target = self.cache_dir / folder / f"{key}.wav"
        if migrate and not target.exists():
            # 旧版只有指纹文件名，按首次命中的实际用途归档。
            legacy = self.cache_dir / target.name
            if not legacy.is_file():
                legacy = self.cache_dir / "legacy" / target.name
            if legacy.is_file():
                try:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    legacy.rename(target)
                except OSError:
                    if not target.exists():
                        return legacy
        return target

    def _files(self):
        for folder in ("", "legacy", *CACHE_GROUPS.values()):
            for path in (self.cache_dir / folder).glob("*.wav"):
                if path.is_file():
                    yield path

    def has(self, key: str, group: str = "dialogue") -> bool:
        if not self.enabled:
            return False
        p = self._path_for(key, group, migrate=True)
        try:
            return p.is_file() and p.stat().st_size >= MIN_VALID_WAV_BYTES
        except OSError:
            return False

    def get(self, key: str, group: str = "dialogue") -> bytes | None:
        if not self.enabled:
            return None
        p = self._path_for(key, group, migrate=True)
        try:
            if not p.is_file():
                self.misses += 1
                return None
            data = p.read_bytes()
            if len(data) < MIN_VALID_WAV_BYTES or data[:4] != b"RIFF":
                self.misses += 1
                return None
            try:
                os.utime(p, None)
            except OSError:
                pass
            self.hits += 1
            return data
        except OSError:
            self.misses += 1
            return None

    def put(self, key: str, raw_wav: bytes, group: str = "dialogue") -> bool:
        if not self.enabled:
            return False
        fixed = finalize_wav_bytes(raw_wav)
        if fixed is None:
            return False
        try:
            target = self._path_for(key, group)
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.parent / f".{key}.{os.getpid()}.tmp"
            tmp.write_bytes(fixed)
            os.replace(tmp, target)
            self._prune()
            return True
        except OSError as exc:
            print(f"[tts_cache] 写入缓存失败: {exc}")
            return False

    def _prune(self) -> None:
        try:
            files = list(self._files())
            if len(files) <= self.max_entries:
                return
            files.sort(key=lambda p: p.stat().st_mtime)
            for stale in files[: len(files) - self.max_entries]:
                try:
                    stale.unlink()
                except OSError:
                    pass
        except OSError:
            pass

    def stats(self) -> dict[str, Any]:
        count = 0
        if self.cache_dir.is_dir():
            try:
                count = sum(1 for _ in self._files())
            except OSError:
                count = 0
        return {
            "enabled": self.enabled,
            "dir": str(self.cache_dir),
            "entries": count,
            "hits": self.hits,
            "misses": self.misses,
        }
