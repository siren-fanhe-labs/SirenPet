#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""KWS 唤醒词配置化转换与校验（中文 / 英文 / 中英混排 -> sherpa-onnx tokens）。

支持 config.json 中 kws.keywords 填写：
  1. 中文唤醒词：例如 "赛莲赛莲"、"小美人鱼"、"赛莲赛莲 :1.2 #0.3"
  2. 英文唤醒词：例如 "Hey Siren"、"Hello Mermaid"（查内置 en.phone 词典，不区分大小写）
  3. 中英混排：例如 "你好 Siren"、"嗨 Alice"
  4. 原始音素行（高级）：例如 "s ài l ián s ài l ián @赛莲赛莲"、"T IY0 F AA0 @TIFA"

生成结果原子写入可写数据目录（SirenPetData/kws_keywords.txt），
逐 token 严格对照 tokens.txt 校验，绝不输出 OOV 导致 KeywordSpotter 启动失败。
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

# 允许在唤醒词末尾附带 sherpa-onnx 的逐词调参，如 ":1.5" 或 "#0.3"
_EXTRA_OPT_RE = re.compile(r"(?:^|\s)([:#][+-]?\d+(?:\.\d+)?)")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_ASCII_WORD_RE = re.compile(r"[A-Za-z][A-Za-z']*")
_SEGMENT_RE = re.compile(r"[\u4e00-\u9fff]+|[A-Za-z][A-Za-z']*")

_JQX_Y_MAP = str.maketrans({"ǖ": "ū", "ǘ": "ú", "ǚ": "ǔ", "ǜ": "ù", "ü": "u"})
_FALLBACK_VOWEL_MAP = str.maketrans({"ǖ": "ū", "ü": "u"})
_EN_LEXICON_CACHE: dict[str, dict[str, list[str]]] = {}


def load_en_lexicon(tokens_path: str | Path) -> dict[str, list[str]]:
    """按需懒加载同目录（或 tools/ 下）的 en.phone 英文音素词典。"""
    base = Path(tokens_path).resolve().parent
    candidates = (base / "en.phone", base / "tools" / "en.phone")
    lex_path = next((p for p in candidates if p.is_file()), None)
    if lex_path is None:
        return {}

    key = str(lex_path)
    if key in _EN_LEXICON_CACHE:
        return _EN_LEXICON_CACHE[key]

    lex: dict[str, list[str]] = {}
    for line in lex_path.read_text(encoding="utf-8", errors="replace").splitlines():
        parts = line.strip().split()
        if len(parts) < 2:
            continue
        word = parts[0]
        if "(" in word:
            continue
        upper = word.upper()
        if upper not in lex:
            lex[upper] = parts[1:]

    _EN_LEXICON_CACHE[key] = lex
    return lex


def load_token_set(tokens_path: str | Path) -> set[str]:
    tokens: set[str] = set()
    p = Path(tokens_path)
    if not p.is_file():
        return tokens
    for line in p.read_text(encoding="utf-8", errors="replace").splitlines():
        parts = line.strip().split()
        if parts:
            tokens.add(parts[0])
    return tokens


def resolve_generated_keywords_path(config_path: str | Path, fallback_root: str | Path) -> Path:
    """解析生成的 kws_keywords.txt 可写路径：优先 SirenPetData/kws_keywords.txt。"""
    env_path = os.environ.get("SIREN_KWS_KEYWORDS_PATH", "").strip()
    if env_path:
        return Path(env_path).expanduser().resolve()

    cfg = Path(config_path).expanduser().resolve()
    fb = Path(fallback_root).expanduser().resolve()
    if cfg.parent.name.lower() == "config":
        data_root = cfg.parent.parent
        # 开发模式下 config/config.json 在仓库根目录，统一写入已 gitignore 的 SirenPetData/
        if data_root != fb:
            return (data_root / "kws_keywords.txt").resolve()
    return (fb / "SirenPetData" / "kws_keywords.txt").resolve()


def _extract_opts(raw: str) -> tuple[str, list[str]]:
    opts: list[str] = []

    def _collect(m: re.Match[str]) -> str:
        opts.append(m.group(1))
        return " "

    cleaned = _EXTRA_OPT_RE.sub(_collect, raw).strip()
    return cleaned, opts


def _is_raw_phoneme_line(body: str, token_set: set[str]) -> bool:
    """判断用户是否直接写了原始音素行（含空格分隔的合法 tokens，可选末尾 @显示名）。"""
    if "@" in body:
        left, _ = body.split("@", 1)
        parts = left.strip().split()
        return bool(parts) and all(tok in token_set for tok in parts)
    parts = body.split()
    return len(parts) >= 2 and all(tok in token_set for tok in parts)


def _chinese_to_tokens(phrase: str, token_set: set[str]) -> list[str] | None:
    """使用 pypinyin（词级 strict=False）将中文短语转为 sherpa-onnx ppinyin token 列表。"""
    from pypinyin import Style, pinyin

    cjk_only = "".join(_CJK_RE.findall(phrase))
    if not cjk_only:
        return None

    initials = pinyin(cjk_only, style=Style.INITIALS, strict=False, errors="ignore")
    finals = pinyin(cjk_only, style=Style.FINALS_TONE, strict=False, errors="ignore")
    if len(initials) != len(cjk_only) or len(finals) != len(cjk_only):
        return None

    out: list[str] = []
    for ini_list, fin_list in zip(initials, finals):
        ini = ini_list[0].strip() if ini_list else ""
        fin = fin_list[0].strip() if fin_list else ""
        if ini in ("j", "q", "x", "y"):
            fin = fin.translate(_JQX_Y_MAP)
        if fin and fin not in token_set:
            fin = fin.translate(_FALLBACK_VOWEL_MAP)

        if ini:
            if ini not in token_set:
                return None
            out.append(ini)
        if fin:
            if fin not in token_set:
                return None
            out.append(fin)

    return out if out else None


def convert_keyword_entry(
    raw_entry: Any,
    token_set: set[str],
    en_lexicon: dict[str, list[str]] | None = None,
) -> tuple[str | None, str]:
    """把单条配置转为 keywords.txt 的标准行；返回 (line_or_None, reason)。"""
    raw = str(raw_entry or "").strip()
    if not raw or raw.startswith("#"):
        return None, "空条目"

    body, opts = _extract_opts(raw)
    if not body:
        return None, "缺少唤醒词正文"

    # 1) 用户直接手写原始音素行（含英文/日文手写音素）
    if _is_raw_phoneme_line(body, token_set):
        if "@" in body:
            left, display = body.split("@", 1)
            toks = left.strip().split()
            display = re.sub(r"\s+", "_", display.strip()) or "".join(toks)
        else:
            toks = body.split()
            display = "".join(toks)
        pieces = toks + opts + [f"@{display}"]
        return " ".join(pieces), ""

    # 2) 中文 / 英文 / 中英混排自动转音素（支持 "词组 @自定义显示名"）
    if "@" in body:
        phrase_part, display_part = body.split("@", 1)
        phrase = phrase_part.strip()
        display = re.sub(r"\s+", "_", display_part.strip()) or re.sub(r"\s+", "_", phrase)
    else:
        phrase = body
        display = re.sub(r"\s+", "_", body)

    segments = _SEGMENT_RE.findall(phrase)
    if not segments:
        return None, f"无法识别有效中文或英文内容: {raw}"

    toks: list[str] = []
    for seg in segments:
        if _CJK_RE.search(seg):
            try:
                seg_toks = _chinese_to_tokens(seg, token_set)
            except Exception as exc:  # noqa: BLE001
                return None, f"pypinyin 转换失败({raw}): {exc}"
            if not seg_toks:
                return None, f"中文片段存在 tokens.txt 不支持的音素({seg}): {raw}"
            toks.extend(seg_toks)
        else:
            lex = en_lexicon or {}
            phones = lex.get(seg.upper())
            if not phones:
                return None, f"英文词 '{seg}' 不在 en.phone 词典中（可改写为原始音素行，如 'T IY0 F AA0 @TIFA'）: {raw}"
            if not all(ph in token_set for ph in phones):
                return None, f"英文词 '{seg}' 含 tokens.txt 不支持的音素: {raw}"
            toks.extend(phones)

    if not toks:
        return None, f"无法生成有效音素序列: {raw}"

    pieces = toks + opts + [f"@{display}"]
    return " ".join(pieces), ""


def build_keywords_content(
    entries: list[Any],
    token_set: set[str],
    en_lexicon: dict[str, list[str]] | None = None,
) -> tuple[str, list[str]]:
    """批量转换并去重；返回 (keywords_txt_content, warnings)。"""
    lines: list[str] = []
    seen: set[str] = set()
    warnings: list[str] = []

    for item in entries:
        line, err = convert_keyword_entry(item, token_set, en_lexicon=en_lexicon)
        if not line:
            if err and err != "空条目":
                warnings.append(err)
            continue
        if line not in seen:
            seen.add(line)
            lines.append(line)

    content = ("\n".join(lines) + "\n") if lines else ""
    return content, warnings


def sync_keywords_file(
    config: dict[str, Any] | None,
    *,
    tokens_path: str | Path,
    default_keywords_path: str | Path,
    generated_keywords_path: str | Path,
) -> tuple[str, bool]:
    """根据 config.kws.keywords 同步生成 kws_keywords.txt。

    返回 (最终生效的 keywords.txt 路径, 本次是否更新了文件内容)。
    若 config 未配置 kws.keywords 或全部条目非法，安全回退到 default_keywords_path。
    """
    kws_cfg = (config or {}).get("kws") or {}
    raw_keywords = kws_cfg.get("keywords") if isinstance(kws_cfg, dict) else None
    default_path = str(Path(default_keywords_path).resolve())

    if not isinstance(raw_keywords, list) or not raw_keywords:
        return default_path, False

    token_set = load_token_set(tokens_path)
    if not token_set:
        print(f"[kws] 警告：无法读取 {tokens_path}，回退默认唤醒词文件")
        return default_path, False

    # 仅在配置含英文字母时才按需加载 12.6 万词 en.phone，纯中文零额外启动耗时
    needs_en = any(_ASCII_WORD_RE.search(str(item or "")) for item in raw_keywords)
    en_lexicon = load_en_lexicon(tokens_path) if needs_en else None

    content, warnings = build_keywords_content(raw_keywords, token_set, en_lexicon=en_lexicon)
    for w in warnings:
        print(f"[kws] 唤醒词跳过：{w}")

    if not content:
        print("[kws] 警告：config.json 中的 kws.keywords 无有效条目，回退默认唤醒词文件")
        return default_path, False

    target = Path(generated_keywords_path)
    try:
        old_content = target.read_text(encoding="utf-8") if target.is_file() else None
        if old_content == content:
            return str(target), False
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.parent / f".{target.name}.{os.getpid()}.tmp"
        tmp.write_text(content, encoding="utf-8", newline="\n")
        os.replace(tmp, target)
        count = len([ln for ln in content.splitlines() if ln.strip()])
        print(f"[kws] 已根据 config.json 更新唤醒词文件（共 {count} 条）：{target}")
        return str(target), True
    except OSError as exc:
        print(f"[kws] 写入 {target} 失败，回退默认唤醒词文件：{exc}")
        return default_path, False
