#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""本地语音助手：KWS 唤醒 -> VAD 录音 -> SenseVoice ASR -> 前端多轮对话。

状态机
------
IDLE       麦克风流持续喂给 KeywordSpotter；赛莲正在说话时自动静音麦克风。
           命中唤醒词 -> 弹聊天框 + 本地播报“在的，王子殿下！” -> RECORDING。
RECORDING  同一路麦克风改喂 VoiceActivityDetector，不再喂 KWS。
           静音超过 0.8 秒 -> THINKING。
THINKING   录音交给 SenseVoice 识别；识别文本 POST 给前端。
           普通文本 -> FOLLOW_UP；包含“再见 / 拜拜 / 不聊了” -> 告别并回 IDLE。
FOLLOW_UP  保持 VAD 监听，60 秒内可以继续说下一句（多轮连续对话）；
           60 秒内没有任何人声 -> 先播一句告别语，再自动回 IDLE。

关键约束
--------
* 全程只开一个 sounddevice.InputStream，避免两路流抢麦克风。
* 音频回调里只做「复制 + 入队」，KWS / VAD / ASR 全部在主线程跑。
* Silero VAD 每帧必须正好 512 个采样点（16kHz），用缓冲区切分保证。
* 半双工回声保护：轮询桌宠 /state 的 speaking 字段，赛莲播报 TTS 期间丢掉
  麦克风输入，否则会把自己的问候 / 回复当成用户说话再识别一遍。

运行（先启动桌宠，否则 HTTP 请求会失败但不影响识别）：
    conda activate sirenpet
    python voice_server/kws_assistant.py
"""

import glob
import json
import os
import queue
import random
import sys
import threading
import time
import unicodedata
from collections import deque
from enum import Enum

import numpy as np
import requests
import sherpa_onnx
import sounddevice as sd

_SELF_DIR = os.path.dirname(os.path.abspath(__file__))
if _SELF_DIR not in sys.path:
    sys.path.insert(0, _SELF_DIR)

from kws_keywords import resolve_generated_keywords_path, sync_keywords_file

# Windows 打包后的控制台通常是 GBK。即使未来出现无法编码的字符，
# 也只替换成 "?"，绝不让 print 抛 UnicodeEncodeError 把语音助手整个搞崩。
for _stream in (sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True, write_through=True)
        except Exception:
            pass

if getattr(sys, "frozen", False):
    # PyInstaller onefile/onedir：模型在 sys._MEIPASS/py_scripts/models
    _MEIPASS = os.path.abspath(getattr(sys, "_MEIPASS", os.path.dirname(sys.executable)))
    HERE = os.path.join(_MEIPASS, "py_scripts")
    PROJECT_ROOT = _MEIPASS
    EXE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(sys.executable)))
else:
    HERE = os.path.dirname(os.path.abspath(__file__))
    PROJECT_ROOT = os.path.dirname(HERE)
    EXE_ROOT = PROJECT_ROOT

# Electron 通过 SIREN_CONFIG_PATH 指向持久化配置（SirenPetData/config/config.json）
CONFIG_PATH = os.environ.get("SIREN_CONFIG_PATH") or os.path.join(EXE_ROOT, "config", "config.json")
MODEL_ROOT = os.environ.get("SIREN_KWS_MODELS_DIR") or (
    os.path.join(HERE, "models")
    if os.path.isdir(os.path.join(HERE, "models"))
    else os.path.join(PROJECT_ROOT, "models", "kws_asr")
)

# --- 父进程看门狗 -----------------------------------------------------------
_PARENT_PID = int(os.environ.get("SIREN_PARENT_PID", "0") or 0)


def _is_pid_alive(pid: int) -> bool:
    if os.name == "nt":
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            # 无法查询时宁可认为父进程还活着，避免误杀；ACCESS_DENIED = 5
            return kernel32.GetLastError() == 5
        try:
            code = ctypes.c_ulong()
            ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
            return (not ok) or code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _watch_parent(pid: int) -> None:
    while True:
        time.sleep(2)
        if not _is_pid_alive(pid):
            print("[kws] 父进程已退出，关闭语音助手")
            os._exit(0)


if _PARENT_PID:
    print(f"[kws] 父进程看门狗已启动 pid={_PARENT_PID}")
    threading.Thread(target=_watch_parent, args=(_PARENT_PID,), daemon=True).start()

# --- 三个模型的路径（按当前仓库结构写死，换模型只需要改这里）---------------
KWS_DIR = os.path.join(MODEL_ROOT, "kws")                       # encoder/decoder/joiner/tokens/keywords
VAD_MODEL_PATH = os.path.join(MODEL_ROOT, "vad", "silero_vad.onnx")
ASR_DIR = os.path.join(MODEL_ROOT, "asr")                       # SenseVoice: model.onnx + tokens.txt

SAMPLE_RATE = 16000
VAD_WINDOW = 512          # Silero VAD 固定窗口：16kHz 下 512 个采样点
BLOCK_SIZE = 512          # 麦克风块大小，正好等于一个 VAD 窗口（32ms）
MIC_CHANNELS = 1

# --- 对话参数 ---------------------------------------------------------------
VAD_MIN_SILENCE = 0.8     # 需求 3：静音 0.8 秒才结束当前这句话，避免把句子切碎
VAD_MIN_SPEECH = 0.25     # 短于 0.25 秒的声音当噪声
MAX_RECORD_SECONDS = 15.0 # 首句一直不说话时的安全上限
FOLLOW_UP_SECONDS = 60.0  # 需求：连续 60 秒没人声才告别退出，给用户充分思考时间
SPEAKING_POLL_INTERVAL = 0.4
ENABLE_ECHO_GUARD = True  # 赛莲说话时静音麦克风，避免 TTS 回声被当成用户输入

# 唤醒词说完后，用最近 2.5 秒音频做声纹验证
WAKE_AUDIO_SECONDS = 2.5
MAX_WAKE_SAMPLES = int(WAKE_AUDIO_SECONDS * SAMPLE_RATE)

# 右键菜单会改写 config.json，这里定时检查文件是否变化
VOICEPRINT_RELOAD_INTERVAL = 2.0

# --- 桌宠 / 前端接口 ---------------------------------------------------------
# 主进程的桥接端口可能因 8756 被占用而顺延，所以由 Electron 通过环境变量传入。
PET_BRIDGE_BASE = f"http://127.0.0.1:{os.environ.get('PET_BRIDGE_PORT', '8756')}"
PET_ACTION_URL = f"{PET_BRIDGE_BASE}/action"                    # 播动作
PET_STATE_URL = f"{PET_BRIDGE_BASE}/state"                      # 查询是否正在说话
CHAT_SEND_URL = f"{PET_BRIDGE_BASE}/chat/send"                  # 文字送前端
WAKE_ACTION = "surprise"

WAKE_REPLY = "在的，王子殿下！"
EXIT_REPLY = "王子殿下再见，赛莲会想你的！"
EXIT_KEYWORDS = ("再见", "拜拜", "不聊了")
EXIT_NEGATIONS = ("不要", "不想", "别说", "别讲", "没说", "还没", "不是")

# 复用本地 HTTP 连接，避免每 0.4s 轮询产生大量 TIME_WAIT 短连接
HTTP_SESSION = requests.Session()

# 需求 5：FOLLOW_UP 超时无人说话时的告别语随机池（全部走本地 TTS，不耗 token）
TIMEOUT_REPLIES = (
    "王子殿下是不是很忙呀？那我先不打扰您啦，需要我的时候再叫我哦~",
    "王子殿下肯定在忙，赛莲乖乖等您~",
)


class State(Enum):
    IDLE = "IDLE"
    RECORDING = "RECORDING"
    THINKING = "THINKING"
    FOLLOW_UP = "FOLLOW_UP"


# ---------------------------------------------------------------------------
# 模型加载
# ---------------------------------------------------------------------------
def find_onnx(prefix):
    """KWS 模型文件名带 epoch/chunk 后缀，用前缀匹配，避免硬编码。"""
    hits = sorted(glob.glob(os.path.join(KWS_DIR, prefix + "*.onnx")))
    if not hits:
        sys.exit(f"[错误] {KWS_DIR} 下找不到 {prefix}*.onnx")
    if len(hits) > 1:
        print(f"[warn] {prefix} 匹配到多个 onnx，使用 {os.path.basename(hits[0])}")
    return hits[0]


def parse_kws_settings(config):
    """从 config.json 的 kws 段读取可自定义应答语与唤醒词指纹，缺省回退默认值。"""
    kws_cfg = (config or {}).get("kws") or {}
    if not isinstance(kws_cfg, dict):
        kws_cfg = {}

    wake_reply = str(kws_cfg.get("wake_reply") or "").strip() or WAKE_REPLY
    exit_reply = str(kws_cfg.get("exit_reply") or "").strip() or EXIT_REPLY

    raw_exit_kw = kws_cfg.get("exit_keywords")
    if isinstance(raw_exit_kw, list):
        exit_keywords = tuple(str(x).strip() for x in raw_exit_kw if str(x or "").strip()) or EXIT_KEYWORDS
    else:
        exit_keywords = EXIT_KEYWORDS

    raw_timeouts = kws_cfg.get("timeout_replies")
    if isinstance(raw_timeouts, list):
        timeout_replies = tuple(str(x).strip() for x in raw_timeouts if str(x or "").strip()) or TIMEOUT_REPLIES
    else:
        timeout_replies = TIMEOUT_REPLIES

    raw_keywords = kws_cfg.get("keywords")
    keywords_fp = json.dumps(raw_keywords, ensure_ascii=False, sort_keys=True) if isinstance(raw_keywords, list) else ""

    raw_mode = str(kws_cfg.get("input_mode") or "").strip().lower()
    if raw_mode in ("kws", "vad", "ptt", "off"):
        input_mode = raw_mode
    elif kws_cfg.get("enabled") is False:
        input_mode = "off"
    else:
        input_mode = "kws"

    raw_hotkey = kws_cfg.get("ptt_hotkey")
    if isinstance(raw_hotkey, dict):
        try:
            hotkey_vk = int(raw_hotkey.get("vk") or 0xA3)
        except (TypeError, ValueError):
            hotkey_vk = 0xA3
        hotkey_label = str(raw_hotkey.get("label") or "").strip() or "右 Ctrl"
        hotkey_code = str(raw_hotkey.get("code") or "").strip() or "ControlRight"
    else:
        hotkey_vk, hotkey_code, hotkey_label = 0xA3, "ControlRight", "右 Ctrl"

    return {
        "wake_reply": wake_reply,
        "exit_reply": exit_reply,
        "exit_keywords": exit_keywords,
        "timeout_replies": timeout_replies,
        "keywords_fp": keywords_fp,
        "input_mode": input_mode,
        "ptt_hotkey": {"vk": hotkey_vk, "code": hotkey_code, "label": hotkey_label},
    }


def build_kws(config=None):
    """加载 KWS：encoder + decoder + joiner + tokens + keywords（支持 config.kws.keywords 自动生成与回退）。"""
    tokens = os.path.join(KWS_DIR, "tokens.txt")
    default_keywords = os.path.join(KWS_DIR, "keywords.txt")
    for path in (tokens, default_keywords):
        if not os.path.isfile(path):
            sys.exit(f"[错误] 缺少文件：{path}")

    generated_keywords = resolve_generated_keywords_path(CONFIG_PATH, EXE_ROOT)
    keywords, _ = sync_keywords_file(
        config,
        tokens_path=tokens,
        default_keywords_path=default_keywords,
        generated_keywords_path=generated_keywords,
    )

    encoder = find_onnx("encoder")
    decoder = find_onnx("decoder")
    joiner = find_onnx("joiner")

    print(f"[kws] encoder : {os.path.basename(encoder)}")
    print(f"[kws] decoder : {os.path.basename(decoder)}")
    print(f"[kws] joiner  : {os.path.basename(joiner)}")
    print(f"[kws] keywords: {keywords}")

    def _create(kw_path):
        return sherpa_onnx.KeywordSpotter(
            tokens=tokens,
            encoder=encoder,
            decoder=decoder,
            joiner=joiner,
            keywords_file=kw_path,
            num_threads=1,
            sample_rate=SAMPLE_RATE,
            feature_dim=80,
            max_active_paths=4,
            keywords_score=1.0,
            keywords_threshold=0.25,
            num_trailing_blanks=1,
            provider="cpu",
        )

    try:
        return _create(keywords)
    except Exception as exc:
        if os.path.abspath(keywords) != os.path.abspath(default_keywords):
            print(f"[kws] 加载自定义唤醒词文件失败({exc})，自动回退默认文件: {default_keywords}")
            return _create(default_keywords)
        raise


def build_vad():
    """加载 Silero VAD；静音 0.8 秒即结束当前句。"""
    if not os.path.isfile(VAD_MODEL_PATH):
        sys.exit(f"[错误] 找不到 VAD 模型：{VAD_MODEL_PATH}")

    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = VAD_MODEL_PATH
    config.silero_vad.threshold = 0.5
    config.silero_vad.min_silence_duration = VAD_MIN_SILENCE
    config.silero_vad.min_speech_duration = VAD_MIN_SPEECH
    # 单段语音最长 15 秒，超了 VAD 会主动切段，避免内存无限增长
    config.silero_vad.max_speech_duration = MAX_RECORD_SECONDS
    config.silero_vad.window_size = VAD_WINDOW
    config.sample_rate = SAMPLE_RATE
    config.num_threads = 1
    config.provider = "cpu"

    if not config.validate():
        sys.exit("[错误] VAD 配置校验失败")

    print(f"[vad] model={os.path.basename(VAD_MODEL_PATH)} "
          f"min_silence={VAD_MIN_SILENCE:.1f}s "
          f"window={VAD_WINDOW}")
    return sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=60)


def build_asr():
    """加载 SenseVoice 多语言离线识别模型。"""
    tokens = os.path.join(ASR_DIR, "tokens.txt")
    if not os.path.isfile(tokens):
        sys.exit(f"[错误] 找不到 ASR tokens：{tokens}")

    # 优先用 int8 量化模型，速度更快；没有就退回 fp32
    model = os.path.join(ASR_DIR, "model.int8.onnx")
    if not os.path.isfile(model):
        model = os.path.join(ASR_DIR, "model.onnx")
    if not os.path.isfile(model):
        sys.exit(f"[错误] 找不到 ASR 模型：{ASR_DIR}\\model[.int8].onnx")

    print(f"[asr] model  : {os.path.basename(model)}")
    print(f"[asr] tokens : {os.path.basename(tokens)}")

    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=model,
        tokens=tokens,
        num_threads=2,
        use_itn=True,          # 数字 / 标点做逆文本归一化
        language="auto",       # zh / en / ja / ko / yue 自动判断
        provider="cpu",
        debug=False,
    )


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------
def drain_queue(audio_queue):
    """丢掉积压的旧音频，避免唤醒 / 识别结束后又被旧数据立刻触发。"""
    while True:
        try:
            audio_queue.get_nowait()
        except queue.Empty:
            return


def pop_speech(vad):
    """取出 VAD 已切好的语音段（front 是数据，pop 只负责移除）。"""
    parts = []
    while not vad.empty():
        parts.append(np.asarray(vad.front.samples, dtype=np.float32))
        vad.pop()
    if not parts:
        return np.empty(0, dtype=np.float32)
    return np.concatenate(parts)


def transcribe(recognizer, samples):
    """把一段 float32 / 16kHz 音频交给 SenseVoice，返回识别文本。"""
    if samples.size == 0:
        return ""
    stream = recognizer.create_stream()
    stream.accept_waveform(SAMPLE_RATE, samples)
    recognizer.decode_stream(stream)
    return stream.result.text.strip()


BUILTIN_ASR_FIXUPS = {
    "悠悠酱": "UU酱",
    "优优酱": "UU酱",
    "幽幽酱": "UU酱",
    "柚柚酱": "UU酱",
    "又又酱": "UU酱",
    "油油酱": "UU酱",
    "游游酱": "UU酱",
    "由由酱": "UU酱",
    "亚尔": "芽儿",
    "雅儿": "芽儿",
    "雅尔": "芽儿",
    "亚儿": "芽儿",
    "牙儿": "芽儿",
    "芽尔": "芽儿",
    "呀儿": "芽儿",
    "多肉芽儿": "doro芽儿",
    "多洛芽儿": "doro芽儿",
    "朵洛芽儿": "doro芽儿",
    "多罗芽儿": "doro芽儿",
    "哆啰芽儿": "doro芽儿",
    "雪飘延流": "雪飘岩流",
    "雪飘严流": "雪飘岩流",
    "雪飘言流": "雪飘岩流",
    "雪飘炎流": "雪飘岩流",
    "雪飘颜流": "雪飘岩流",
    "雪飘研流": "雪飘岩流",
    "雪飘盐流": "雪飘岩流",
    "血飘岩流": "雪飘岩流",
    "全导饭盒": "全岛饭盒",
    "全道饭盒": "全岛饭盒",
    "全倒饭盒": "全岛饭盒",
    "全岛饭合": "全岛饭盒",
    "全岛饭和": "全岛饭盒",
}


def apply_asr_fixups(text, fixups):
    """按内置纠错表 + config.asr.fixups 纠正专有名词的 ASR 误识别。"""
    if not text:
        return text
    merged = dict(BUILTIN_ASR_FIXUPS)
    if isinstance(fixups, dict):
        merged.update(fixups)
    applied = []
    for wrong, right in merged.items():
        if not wrong or right is None:
            continue
        if wrong in text:
            text = text.replace(wrong, str(right))
            applied.append(f"{wrong}->{right}")
    if applied:
        print("[asr] 纠正:", ", ".join(applied))
    return text


# ASR 常见的无意义结果：语气词、纯标点、单个字母等
MEANINGLESS_ASR = {
    "嗯", "哦", "啊", "呃", "额", "噢", "唉", "诶", "欸", "哈", "呵", "唔", "嘛", "呀", "吧",
    "嗯嗯", "哦哦", "啊啊", "哈哈", "呵呵", "呃呃", "唔唔", "诶诶", "噢噢", "唉唉",
    "yeah", "yep", "ok", "okay", "hello", "hi", "hey",
}
MEANINGFUL_SINGLE = set("好要不要是对行来走吃睡买玩看听")


def normalize_asr_text(text):
    """去掉空白、标点和符号，英文转小写，方便判断是否有实际内容。"""
    chars = []
    for ch in str(text or ""):
        if ch.isspace():
            continue
        category = unicodedata.category(ch)
        if category.startswith("P") or category.startswith("S"):
            continue
        chars.append(ch)
    return "".join(chars).lower()


def is_meaningless_asr(text):
    """单个语气词 / 单个字母 / 纯标点视为无意义识别。"""
    clean = normalize_asr_text(text)
    if not clean:
        return True
    if clean in MEANINGLESS_ASR:
        return True
    if len(clean) == 1 and clean not in MEANINGFUL_SINGLE:
        return True
    return False


def is_exit_command(text, exit_keywords=EXIT_KEYWORDS):
    """判断是否为明确的告别/退出意图，避免“不想说再见”或长句里顺口提到而误退出。"""
    clean = normalize_asr_text(text)
    if not clean:
        return False
    if not any(word in clean for word in exit_keywords):
        return False
    if any(neg in clean for neg in EXIT_NEGATIONS):
        return False
    # 纯短告别（如“再见”“赛莲拜拜”“好了先不聊了”）放行；过长句子只在以告别词收尾时触发
    if len(clean) <= 12:
        return True
    return any(clean.endswith(word) for word in exit_keywords)


def trigger_action(name):
    """让桌宠做一个动作；桌宠没开只打印，不影响后续识别。"""
    try:
        resp = HTTP_SESSION.post(PET_ACTION_URL, json={"name": name}, timeout=2)
        print(f"[action] {resp.status_code} {resp.text.strip()}")
    except requests.RequestException as exc:
        print(f"[action] 请求失败（桌宠未启动？）：{exc}")


def send_to_frontend(text, bypass_llm=False, exit_chat=False, event=None, emotion=None):
    """把文本 POST 给桌宠前端。

    bypass_llm=True：前端直接本地 TTS 播报，不请求大模型（问候 / 告别）。
    exit_chat=True：配合 config.ui.autoHideChat 决定是否自动收起聊天框。
    event：wake / voice / exit / timeout_exit / voiceprint_reject。
    emotion：指定 TTS 音色（如 angry），不传则用默认音色。
    """
    payload = {"text": text, "bypassLLM": bool(bypass_llm)}
    if exit_chat:
        payload["exit"] = True
    if event:
        payload["event"] = event
    if emotion:
        payload["emotion"] = emotion

    try:
        resp = HTTP_SESSION.post(CHAT_SEND_URL, json=payload, timeout=5)
        print(f"[chat] {resp.status_code} {resp.text.strip()}")
    except requests.RequestException as exc:
        print(f"[chat] 请求失败（桌宠未启动？）：{exc}")


def pet_is_speaking():
    """查询前端是否正在播放 TTS；查询失败一律当作没在说话。"""
    if not ENABLE_ECHO_GUARD:
        return False
    try:
        resp = HTTP_SESSION.get(PET_STATE_URL, timeout=0.3)
        return bool(resp.json().get("speaking"))
    except (requests.RequestException, ValueError):
        return False


# ---------------------------------------------------------------------------
# 声纹验证
# ---------------------------------------------------------------------------
def resolve_project_path(value):
    """config 里的相对路径统一按外置模型目录 / 资源根 / 项目根目录解析。"""
    if not value:
        return ""
    if os.path.isabs(value):
        return value
    candidates = [
        os.path.join(PROJECT_ROOT, value),
        os.path.join(EXE_ROOT, value),
        os.path.join(os.path.dirname(EXE_ROOT), value),
        os.path.join(MODEL_ROOT, "voiceprint", os.path.basename(value)),
    ]
    for p in candidates:
        if os.path.isfile(p):
            return p
    return candidates[0]


def resolve_voice_path(value):
    """声纹文件路径：绝对路径直用；否则优先读持久化数据目录（用户自己注册的），
    找不到再回退到打包时内置的默认声纹。

    config.json 位于 <数据根>/config/config.json，数据根在打包版是 SirenPetData。
    用户用 siren_enroll.exe 注册后，声纹写在 <数据根>/my_voice.npy，这里优先命中。
    """
    if not value:
        return ""
    if os.path.isabs(value):
        return value
    data_root = os.path.dirname(os.path.dirname(CONFIG_PATH))
    user_path = os.path.join(data_root, os.path.basename(value))
    if os.path.isfile(user_path):
        return user_path
    bundled = os.path.join(PROJECT_ROOT, value)
    if os.path.isfile(bundled):
        return bundled
    return user_path


def load_config():
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError) as exc:
        print(f"[warn] 读取 config.json 失败，跳过声纹验证：{exc}")
        return {}


def config_mtime():
    """config.json 的修改时间；文件暂时不存在时返回 0。"""
    try:
        return os.path.getmtime(CONFIG_PATH)
    except OSError:
        return 0.0


def voice_file_mtime(config):
    """声纹文件 my_voice.npy 的修改时间，用于支持注册后免重启热更新。"""
    vp = (config or {}).get("voiceprint") or {}
    voice_path = resolve_voice_path(vp.get("my_voice_path"))
    if not voice_path:
        return 0.0
    try:
        return os.path.getmtime(voice_path)
    except OSError:
        return 0.0


def voiceprint_mode(config):
    """返回声纹模式：wake / all / off。没有 mode 时兼容旧的 enabled 字段。"""
    vp = config.get("voiceprint") or {}
    mode = str(vp.get("mode", "")).strip().lower()
    if mode in ("wake", "all", "off"):
        return mode
    return "off" if vp.get("enabled") is False else "all"


def voiceprint_fingerprint(config):
    """只关心声纹相关字段，避免情绪开关变化时白白重载声纹模型。"""
    vp = config.get("voiceprint") or {}
    return (
        voiceprint_mode(config),
        bool(vp.get("enabled", True)),
        str(vp.get("threshold", 0.75)),
        str(vp.get("model_path", "")),
        str(vp.get("my_voice_path", "")),
        bool(vp.get("reply_on_mismatch", True)),
        str(vp.get("mismatch_reply", "")),
        str(vp.get("mismatch_emotion", "angry")),
    )


def build_voiceprint(config):
    """按 config.voiceprint 加载声纹模型；mode=off 或文件缺失时返回 None。"""
    vp = config.get("voiceprint") or {}
    mode = voiceprint_mode(config)
    if mode == "off":
        print("[voiceprint] mode=off，跳过声纹验证")
        return None

    model_path = resolve_project_path(vp.get("model_path"))
    voice_path = resolve_voice_path(vp.get("my_voice_path"))
    threshold = float(vp.get("threshold", 0.75))

    if not os.path.isfile(model_path):
        print(f"[warn] 找不到声纹模型，跳过声纹验证：{model_path}")
        return None
    if not os.path.isfile(voice_path):
        print(f"[warn] 还没有注册声纹，跳过声纹验证：{voice_path}")
        print("       请先运行：python enroll_voice.py")
        return None

    try:
        reference = np.load(voice_path).astype(np.float32).reshape(-1)
    except (OSError, ValueError) as exc:
        print(f"[warn] 读取声纹文件失败，跳过声纹验证：{exc}")
        return None
    norm = np.linalg.norm(reference)
    if norm <= 1e-8:
        print("[warn] 声纹文件内容无效，跳过声纹验证")
        return None
    reference = reference / norm

    config_obj = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=model_path,
        num_threads=1,
        debug=False,
        provider="cpu",
    )
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config_obj)
    print(
        f"[voiceprint] mode={mode} threshold={threshold:.2f} "
        f"dim={extractor.dim} model={os.path.basename(model_path)}"
    )
    return {"extractor": extractor, "reference": reference, "threshold": threshold}


def trim_silence(samples, threshold=0.01, pad=0.1):
    """去掉首尾静音，避免空白把声纹冲淡。"""
    idx = np.flatnonzero(np.abs(samples) > threshold)
    if idx.size == 0:
        return samples
    pad_samples = int(pad * SAMPLE_RATE)
    start = max(0, idx[0] - pad_samples)
    end = min(samples.size, idx[-1] + pad_samples)
    return samples[start:end]


def extract_embedding(extractor, samples):
    """把一段 float32 / 16kHz 音频转成归一化的声纹向量。"""
    samples = trim_silence(np.asarray(samples, dtype=np.float32))
    if samples.size < SAMPLE_RATE * 0.3:
        return None

    stream = extractor.create_stream()
    stream.accept_waveform(SAMPLE_RATE, samples)
    stream.input_finished()
    if not extractor.is_ready(stream):
        return None

    emb = np.asarray(extractor.compute(stream), dtype=np.float32).reshape(-1)
    norm = np.linalg.norm(emb)
    if norm <= 1e-8:
        return None
    return emb / norm


def verify_voiceprint(voiceprint, samples):
    """返回 (是否通过, 相似度)。未启用声纹时直接放行。"""
    if voiceprint is None:
        return True, 1.0

    embedding = extract_embedding(voiceprint["extractor"], samples)
    if embedding is None:
        print("[voiceprint] 无法从这段音频提取声纹")
        return False, 0.0

    score = float(np.dot(embedding, voiceprint["reference"]))
    return score >= voiceprint["threshold"], score


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def _normalize_device_label(name: str) -> str:
    """去除 Chromium/Windows 设备名前缀（如 '默认 - ' / 'Default - '）并小写化，便于跨 API 匹配。"""
    text = str(name or "").strip()
    for prefix in ("默认 - ", "通信 - ", "Default - ", "Communications - "):
        if text.lower().startswith(prefix.lower()):
            text = text[len(prefix):].strip()
    return text.lower()


def resolve_input_device(preferred_name: str = "") -> tuple[int | None, str]:
    """按配置名称解析 sounddevice 输入设备索引；空或未找到时回退系统默认（0 麦克风时不崩溃）。"""
    try:
        default_dev = sd.query_devices(kind="input")
        default_name = str(default_dev.get("name", "系统默认")) if isinstance(default_dev, dict) else "系统默认"
    except Exception:
        default_name = "无可用麦克风"

    target_raw = str(preferred_name or "").strip()
    if not target_raw:
        return None, default_name

    target_norm = _normalize_device_label(target_raw)
    if not target_norm:
        return None, default_name

    try:
        devices = sd.query_devices()
    except Exception:
        return None, default_name

    try:
        default_hostapi = int(sd.default.hostapi)
    except Exception:
        default_hostapi = -1

    inputs = []
    for idx, dev in enumerate(devices):
        if int(dev.get("max_input_channels", 0) or 0) <= 0:
            continue
        dev_name = str(dev.get("name", "")).strip()
        dev_norm = _normalize_device_label(dev_name)
        is_def_api = 1 if int(dev.get("hostapi", -1)) == default_hostapi else 0
        inputs.append((is_def_api, idx, dev_name, dev_norm))

    # 优先默认 HostAPI，其次按精确匹配 -> 双向包含匹配（兼容 Windows MME 31 字符截断）
    inputs.sort(key=lambda item: (-item[0], item[1]))
    for _, idx, dev_name, dev_norm in inputs:
        if dev_norm == target_norm:
            return idx, dev_name
    for _, idx, dev_name, dev_norm in inputs:
        if dev_norm and (target_norm in dev_norm or dev_norm in target_norm):
            return idx, dev_name

    print(f"[mic] 未找到指定麦克风「{target_raw}」，回退系统默认：{default_name}")
    return None, default_name


def _open_input_stream(device_index, callback):
    """打开麦克风输入流：优先 16kHz，若设备仅支持 44.1k/48k（如部分声卡/蓝牙耳机）则自动线性重采样到 16kHz。"""
    try:
        stream = sd.InputStream(
            device=device_index,
            samplerate=SAMPLE_RATE,
            channels=MIC_CHANNELS,
            dtype="float32",
            blocksize=BLOCK_SIZE,
            callback=callback,
        )
        return stream, SAMPLE_RATE
    except Exception as first_err:
        try:
            dev_info = sd.query_devices(device_index if device_index is not None else sd.default.device[0])
            native_sr = int(round(float(dev_info.get("default_samplerate") or 48000)))
        except Exception:
            native_sr = 48000
        if native_sr <= 0 or native_sr == SAMPLE_RATE:
            raise first_err

        native_block = max(1, int(round(BLOCK_SIZE * native_sr / SAMPLE_RATE)))

        def _resampled_callback(indata, frames, time_info, status):
            mono = indata[:, 0]
            out_len = max(1, int(round(mono.size * SAMPLE_RATE / native_sr)))
            xp = np.linspace(0.0, 1.0, num=mono.size, endpoint=False)
            x = np.linspace(0.0, 1.0, num=out_len, endpoint=False)
            resampled = np.interp(x, xp, mono).astype(np.float32, copy=False)
            callback(resampled.reshape(-1, 1), out_len, time_info, status)

        stream = sd.InputStream(
            device=device_index,
            samplerate=native_sr,
            channels=MIC_CHANNELS,
            dtype="float32",
            blocksize=native_block,
            callback=_resampled_callback,
        )
        print(f"[mic] 设备不支持 16000Hz，已自动以 {native_sr}Hz 采集并实时重采样至 16000Hz")
        return stream, native_sr


def _is_vk_pressed(vk_code: int) -> bool:
    """Windows 零依赖检测物理按键是否处于按下状态（无需全局钩子或管理员权限）。"""
    if os.name != "nt" or not vk_code:
        return False
    try:
        import ctypes
        return bool(ctypes.windll.user32.GetAsyncKeyState(int(vk_code)) & 0x8000)
    except Exception:
        return False


def run_ptt_loop(config: dict, kws_settings: dict) -> None:
    """按住热键说话模式（纯 ASR）：跳过 KWS 与 VAD，平时 0 推理占用，松开立刻识别。"""
    asr = build_asr()
    asr_fixups = config.get("asr", {}).get("fixups", {}) or {}
    voiceprint = build_voiceprint(config)
    voiceprint_mode_value = voiceprint_mode(config)
    vp_config = config.get("voiceprint") or {}
    voiceprint_reply_on_mismatch = bool(vp_config.get("reply_on_mismatch", True))
    voiceprint_mismatch_reply = str(vp_config.get("mismatch_reply", "")).strip()
    voiceprint_mismatch_emotion = str(vp_config.get("mismatch_emotion", "angry")).strip() or "angry"
    voiceprint_fp = voiceprint_fingerprint(config)
    config_mtime_value = config_mtime()
    voice_mtime_value = voice_file_mtime(config)
    next_config_check = time.monotonic() + VOICEPRINT_RELOAD_INTERVAL

    hotkey = kws_settings["ptt_hotkey"]
    hotkey_vk = int(hotkey["vk"])
    hotkey_label = str(hotkey["label"])

    preferred_mic = (
        os.environ.get("SIREN_INPUT_DEVICE", "").strip()
        or str((config.get("audio") or {}).get("inputDeviceName") or "").strip()
    )
    input_device_index, input_device_name = resolve_input_device(preferred_mic)
    print(f"[mic] 输入设备：{input_device_name}" + (f" (index={input_device_index})" if input_device_index is not None else " (默认)"))
    print(f"[ptt] 纯 ASR 按住说话已就绪：按住【{hotkey_label}】(vk={hotkey_vk}) 说话，松开识别……")

    recording = False
    ptt_chunks: list[np.ndarray] = []
    ptt_samples = 0
    ptt_lock = threading.Lock()
    max_ptt_samples = SAMPLE_RATE * 30  # 单次最长 30 秒，防忘松手内存无限涨
    min_ptt_samples = int(SAMPLE_RATE * 0.25)

    def on_ptt_audio(indata, frames, time_info, status):
        nonlocal ptt_samples
        if status:
            print(f"[mic] {status}", file=sys.stderr)
        if not recording:
            return
        with ptt_lock:
            if not recording or ptt_samples >= max_ptt_samples:
                return
            chunk = indata[:, 0].copy()
            ptt_chunks.append(chunk)
            ptt_samples += chunk.size

    was_down = False
    try:
        stream, _sr = _open_input_stream(input_device_index, on_ptt_audio)
    except Exception as exc:
        print(f"[mic] 打开麦克风失败（{input_device_name}）：{exc}，请检查麦克风连接或权限", file=sys.stderr)
        return

    with stream:
        while True:
            check_now = time.monotonic()
            if check_now >= next_config_check:
                next_config_check = check_now + VOICEPRINT_RELOAD_INTERVAL
                mtime = config_mtime()
                if mtime and mtime != config_mtime_value:
                    config_mtime_value = mtime
                    config = load_config()
                    asr_fixups = config.get("asr", {}).get("fixups", {}) or {}
                    next_settings = parse_kws_settings(config)
                    next_hk = next_settings["ptt_hotkey"]
                    if int(next_hk["vk"]) != hotkey_vk or str(next_hk["label"]) != hotkey_label:
                        hotkey_vk = int(next_hk["vk"])
                        hotkey_label = str(next_hk["label"])
                        print(f"[ptt] 热键已热更新为：【{hotkey_label}】(vk={hotkey_vk})")
                    fingerprint = voiceprint_fingerprint(config)
                    v_mtime = voice_file_mtime(config)
                    if fingerprint != voiceprint_fp or v_mtime != voice_mtime_value:
                        voiceprint = build_voiceprint(config)
                        voiceprint_mode_value = voiceprint_mode(config)
                        vp_cfg = config.get("voiceprint") or {}
                        voiceprint_reply_on_mismatch = bool(vp_cfg.get("reply_on_mismatch", True))
                        voiceprint_mismatch_reply = str(vp_cfg.get("mismatch_reply", "")).strip()
                        voiceprint_mismatch_emotion = str(vp_cfg.get("mismatch_emotion", "angry")).strip() or "angry"
                        voiceprint_fp = fingerprint
                        voice_mtime_value = v_mtime

            is_down = _is_vk_pressed(hotkey_vk)
            if is_down and not was_down:
                with ptt_lock:
                    ptt_chunks.clear()
                    ptt_samples = 0
                    recording = True
                print(f"[ptt] 开始录音（按住 {hotkey_label}）…")
            elif not is_down and was_down:
                with ptt_lock:
                    recording = False
                    captured = list(ptt_chunks)
                    total = ptt_samples
                    ptt_chunks.clear()
                    ptt_samples = 0
                if total < min_ptt_samples or not captured:
                    print("[ptt] 按住时间过短，已忽略")
                else:
                    samples = np.concatenate(tuple(captured))
                    dur = samples.size / SAMPLE_RATE
                    print(f"[ptt] 松开按键，收到 {dur:.2f}s 音频，开始 ASR 识别…")
                    vp_ok = True
                    if voiceprint and voiceprint_mode_value == "all":
                        vp_ok, sim = verify_voiceprint(voiceprint, samples)
                        print(f"[voiceprint] PTT 校验 sim={sim:.3f} ok={vp_ok}")
                        if not vp_ok and voiceprint_reply_on_mismatch and voiceprint_mismatch_reply:
                            send_to_frontend(
                                voiceprint_mismatch_reply,
                                bypass_llm=True,
                                emotion=voiceprint_mismatch_emotion,
                            )
                    if vp_ok:
                        text = transcribe(asr, samples)
                        if text:
                            text = apply_asr_fixups(text, asr_fixups)
                        if text and not is_meaningless_asr(text):
                            print(f"[ptt] 识别结果：{text}")
                            send_to_frontend(text)
                        else:
                            print(f"[ptt] 识别为空或无效：{text!r}")

            was_down = is_down
            time.sleep(0.025)


def run_vad_loop(config: dict, kws_settings: dict) -> None:
    """免唤醒自由对话模式（VAD + ASR）：跳过 KWS，检测到人声自动切段识别，支持回声保护与声纹校验。"""
    vad = build_vad()
    asr = build_asr()
    asr_fixups = config.get("asr", {}).get("fixups", {}) or {}
    voiceprint = build_voiceprint(config)
    voiceprint_mode_value = voiceprint_mode(config)
    vp_config = config.get("voiceprint") or {}
    voiceprint_reply_on_mismatch = bool(vp_config.get("reply_on_mismatch", True))
    voiceprint_mismatch_reply = str(vp_config.get("mismatch_reply", "")).strip()
    voiceprint_mismatch_emotion = str(vp_config.get("mismatch_emotion", "angry")).strip() or "angry"
    voiceprint_fp = voiceprint_fingerprint(config)
    config_mtime_value = config_mtime()
    voice_mtime_value = voice_file_mtime(config)
    next_config_check = time.monotonic() + VOICEPRINT_RELOAD_INTERVAL

    audio_queue = queue.Queue()

    def on_audio(indata, frames, time_info, status):
        if status:
            print(f"[mic] {status}", file=sys.stderr)
        audio_queue.put(indata[:, 0].copy())

    vad_tail = np.empty(0, dtype=np.float32)
    was_speaking = False
    next_speaking_poll = 0.0

    def reset_vad():
        nonlocal vad_tail
        vad.reset()
        pop_speech(vad)
        vad_tail = np.empty(0, dtype=np.float32)

    def feed_vad(samples):
        nonlocal vad_tail
        if vad_tail.size:
            samples = np.concatenate((vad_tail, samples))
        usable = samples.size - samples.size % VAD_WINDOW
        for offset in range(0, usable, VAD_WINDOW):
            vad.accept_waveform(samples[offset : offset + VAD_WINDOW])
        vad_tail = samples[usable:]

    preferred_mic = (
        os.environ.get("SIREN_INPUT_DEVICE", "").strip()
        or str((config.get("audio") or {}).get("inputDeviceName") or "").strip()
    )
    input_device_index, input_device_name = resolve_input_device(preferred_mic)
    print(f"[mic] 输入设备：{input_device_name}" + (f" (index={input_device_index})" if input_device_index is not None else " (默认)"))
    print(f"[vad] 免唤醒自由对话已就绪：直接开口说话即可（静音 {VAD_MIN_SILENCE}s 自动识别）……")

    try:
        stream, _sr = _open_input_stream(input_device_index, on_audio)
    except Exception as exc:
        print(f"[mic] 打开麦克风失败（{input_device_name}）：{exc}，请检查麦克风连接或权限", file=sys.stderr)
        return

    with stream:
        while True:
            check_now = time.monotonic()
            if check_now >= next_config_check:
                next_config_check = check_now + VOICEPRINT_RELOAD_INTERVAL
                mtime = config_mtime()
                if mtime and mtime != config_mtime_value:
                    config_mtime_value = mtime
                    config = load_config()
                    asr_fixups = config.get("asr", {}).get("fixups", {}) or {}
                    fingerprint = voiceprint_fingerprint(config)
                    v_mtime = voice_file_mtime(config)
                    if fingerprint != voiceprint_fp or v_mtime != voice_mtime_value:
                        voiceprint = build_voiceprint(config)
                        voiceprint_mode_value = voiceprint_mode(config)
                        vp_cfg = config.get("voiceprint") or {}
                        voiceprint_reply_on_mismatch = bool(vp_cfg.get("reply_on_mismatch", True))
                        voiceprint_mismatch_reply = str(vp_cfg.get("mismatch_reply", "")).strip()
                        voiceprint_mismatch_emotion = str(vp_cfg.get("mismatch_emotion", "angry")).strip() or "angry"
                        voiceprint_fp = fingerprint
                        voice_mtime_value = v_mtime

            try:
                chunk = audio_queue.get(timeout=0.2)
            except queue.Empty:
                continue

            now = time.monotonic()
            if ENABLE_ECHO_GUARD:
                speaking = was_speaking
                if now >= next_speaking_poll:
                    speaking = pet_is_speaking()
                    next_speaking_poll = now + SPEAKING_POLL_INTERVAL
                    if speaking != was_speaking:
                        reset_vad()
                        was_speaking = speaking
                if speaking:
                    continue

            feed_vad(chunk)
            if vad.empty():
                continue

            speech = pop_speech(vad)
            reset_vad()
            if speech.size == 0:
                continue

            if voiceprint is not None and voiceprint_mode_value != "off":
                ok, score = verify_voiceprint(voiceprint, speech)
                print(
                    f"[voiceprint] vad similarity={score:.3f} "
                    f"(mode={voiceprint_mode_value}, threshold={voiceprint['threshold']:.2f})"
                )
                if not ok:
                    print("[REJECT] 声纹不匹配，忽略这段语音")
                    if voiceprint_reply_on_mismatch and voiceprint_mismatch_reply:
                        send_to_frontend(
                            voiceprint_mismatch_reply,
                            bypass_llm=True,
                            event="voiceprint_reject",
                            emotion=voiceprint_mismatch_emotion,
                        )
                    continue

            duration = speech.size / SAMPLE_RATE
            print(f"[vad] 收到 {duration:.2f}s 语音，识别中……")
            text = transcribe(asr, speech)
            text = apply_asr_fixups(text, asr_fixups)
            if text and not is_meaningless_asr(text):
                print(f"[vad] 识别结果：{text}")
                send_to_frontend(text, event="voice")
            else:
                print(f"[vad] 忽略空/无意义识别：{text!r}")


def main():
    # 先读取 config.json，支持自定义中文唤醒词与应答语，并支持运行期热更新
    config = load_config()
    kws_settings = parse_kws_settings(config)
    if kws_settings["input_mode"] == "ptt":
        run_ptt_loop(config, kws_settings)
        return
    if kws_settings["input_mode"] == "vad":
        run_vad_loop(config, kws_settings)
        return
    kws_pending_reload = False

    kws = build_kws(config)
    vad = build_vad()
    asr = build_asr()

    asr_fixups = config.get("asr", {}).get("fixups", {}) or {}
    voiceprint = build_voiceprint(config)
    voiceprint_mode_value = voiceprint_mode(config)
    vp_config = config.get("voiceprint") or {}
    voiceprint_reply_on_mismatch = bool(vp_config.get("reply_on_mismatch", True))
    voiceprint_mismatch_reply = str(vp_config.get("mismatch_reply", "")).strip()
    voiceprint_mismatch_emotion = str(vp_config.get("mismatch_emotion", "angry")).strip() or "angry"
    voiceprint_fp = voiceprint_fingerprint(config)
    config_mtime_value = config_mtime()
    voice_mtime_value = voice_file_mtime(config)
    next_config_check = time.monotonic() + VOICEPRINT_RELOAD_INTERVAL

    # 只有这一路麦克风。回调运行在 PortAudio 线程，绝对不能在里面跑模型。
    audio_queue = queue.Queue()

    def on_audio(indata, frames, time_info, status):
        if status:
            print(f"[mic] {status}", file=sys.stderr)
        # indata 在回调返回后就失效了，必须 copy 一份放进队列
        audio_queue.put(indata[:, 0].copy())

    kws_stream = kws.create_stream()

    # VAD 不足 512 点的尾巴，跨回调拼到下一块
    vad_tail = np.empty(0, dtype=np.float32)
    state = State.IDLE
    record_started = 0.0
    last_activity = 0.0
    was_speaking = False
    next_speaking_poll = 0.0
    # IDLE 下用块队列保留最近几秒音频，避免每 32ms 拷贝整段 40k 采样数组
    wake_chunks = deque()
    wake_samples = 0
    # IDLE 静音门限省电：彻底安静超过 1.6s 时暂停 KWS 解码，有声音瞬间先补喂 0.35s 预缓冲防吞首字
    KWS_SILENCE_RMS = 0.004
    KWS_HANGOVER_SEC = 1.6
    idle_preroll = deque(maxlen=12)
    kws_active_until = 0.0
    kws_awake = False

    def clear_wake_buffer():
        nonlocal wake_samples
        wake_chunks.clear()
        wake_samples = 0

    def append_wake_chunk(samples):
        nonlocal wake_samples
        wake_chunks.append(samples)
        wake_samples += samples.size
        while wake_samples > MAX_WAKE_SAMPLES and len(wake_chunks) > 1:
            dropped = wake_chunks.popleft()
            wake_samples -= dropped.size

    def get_wake_audio():
        if not wake_chunks:
            return np.empty(0, dtype=np.float32)
        audio = np.concatenate(tuple(wake_chunks))
        if audio.size > MAX_WAKE_SAMPLES:
            audio = audio[-MAX_WAKE_SAMPLES:]
        return audio

    def reset_vad():
        nonlocal vad_tail
        vad.reset()
        pop_speech(vad)  # 清掉可能残留的旧语音段
        vad_tail = np.empty(0, dtype=np.float32)

    def reset_to_idle():
        nonlocal state, was_speaking, next_speaking_poll
        reset_vad()
        kws.reset_stream(kws_stream)
        drain_queue(audio_queue)
        clear_wake_buffer()
        state = State.IDLE
        was_speaking = False
        next_speaking_poll = 0.0
        print(f"[fsm] {state.value}：等待唤醒词……")

    def timeout_exit(reason):
        """长时间没人说话：必定先发告别语，再回 IDLE。"""
        reply = random.choice(kws_settings["timeout_replies"])
        print(f"[fsm] {reason}，发送告别语并回到 IDLE")
        # 先 POST 再 reset；前端用 event=timeout_exit 直接本地 TTS 播报
        send_to_frontend(reply, bypass_llm=True, event="timeout_exit")
        reset_to_idle()

    def feed_vad(samples):
        """Silero VAD 要求每次正好 512 点，这里先拼尾巴再按 512 切。"""
        nonlocal vad_tail
        if vad_tail.size:
            samples = np.concatenate((vad_tail, samples))
        usable = samples.size - samples.size % VAD_WINDOW
        for offset in range(0, usable, VAD_WINDOW):
            vad.accept_waveform(samples[offset:offset + VAD_WINDOW])
        vad_tail = samples[usable:].copy()

    preferred_mic = (
        os.environ.get("SIREN_INPUT_DEVICE", "").strip()
        or str((config.get("audio") or {}).get("inputDeviceName") or "").strip()
    )
    input_device_index, input_device_name = resolve_input_device(preferred_mic)
    print(f"[mic] 输入设备：{input_device_name}" + (f" (index={input_device_index})" if input_device_index is not None else " (默认)"))
    print(f"[fsm] {state.value}：等待唤醒词……（Ctrl+C 退出）")

    try:
        stream, _sr = _open_input_stream(input_device_index, on_audio)
    except Exception as exc:
        print(f"[mic] 打开麦克风失败（{input_device_name}）：{exc}，请检查麦克风连接或权限", file=sys.stderr)
        return

    with stream:
        while True:
            # 定时检查 config.json 与声纹文件：右键改开关或重新注册声纹后自动热更新
            check_now = time.monotonic()
            if check_now >= next_config_check:
                next_config_check = check_now + VOICEPRINT_RELOAD_INTERVAL
                mtime = config_mtime()
                if mtime and mtime != config_mtime_value:
                    config_mtime_value = mtime
                    config = load_config()
                    asr_fixups = config.get("asr", {}).get("fixups", {}) or {}
                    next_kws_settings = parse_kws_settings(config)
                    if next_kws_settings["keywords_fp"] != kws_settings["keywords_fp"]:
                        kws_pending_reload = True
                    kws_settings = next_kws_settings
                    fingerprint = voiceprint_fingerprint(config)
                    v_mtime = voice_file_mtime(config)
                    if fingerprint != voiceprint_fp or v_mtime != voice_mtime_value:
                        voiceprint_fp = fingerprint
                        voice_mtime_value = v_mtime
                        voiceprint_mode_value = voiceprint_mode(config)
                        vp_config = config.get("voiceprint") or {}
                        voiceprint_reply_on_mismatch = bool(
                            vp_config.get("reply_on_mismatch", True)
                        )
                        voiceprint_mismatch_reply = str(
                            vp_config.get("mismatch_reply", "")
                        ).strip()
                        voiceprint_mismatch_emotion = (
                            str(vp_config.get("mismatch_emotion", "angry")).strip() or "angry"
                        )
                        voiceprint = build_voiceprint(config)
                        print(
                            "[voiceprint] 已热更新："
                            f"mode={voiceprint_mode_value} "
                            f"{'已加载模型' if voiceprint is not None else '未加载模型'}"
                        )
                else:
                    v_mtime = voice_file_mtime(config)
                    if v_mtime != voice_mtime_value:
                        voice_mtime_value = v_mtime
                        if voiceprint_mode_value != "off":
                            voiceprint = build_voiceprint(config)
                            print(
                                "[voiceprint] 检测到声纹文件更新，已热重载："
                                f"{'已加载模型' if voiceprint is not None else '未加载模型'}"
                            )

            if kws_pending_reload and state is State.IDLE:
                kws_pending_reload = False
                try:
                    kws = build_kws(config)
                    kws_stream = kws.create_stream()
                    print("[kws] 检测到 config.json 唤醒词变更，已热重载")
                except Exception as exc:
                    print(f"[kws] 唤醒词热重载失败，继续沿用旧实例：{exc}")

            try:
                chunk = audio_queue.get(timeout=0.2)
            except queue.Empty:
                # 没有音频时也要让 FOLLOW_UP 的 5 秒计时继续走；
                # 赛莲还在播报时不能算“用户沉默”，避免告别语抢在回复前面
                if (
                    state is State.FOLLOW_UP
                    and time.monotonic() - last_activity >= FOLLOW_UP_SECONDS
                    and not pet_is_speaking()
                ):
                    timeout_exit(f"{FOLLOW_UP_SECONDS:.0f} 秒内没有新对话")
                continue

            now = time.monotonic()

            # ===============================================================
            # 半双工回声保护：赛莲播报 TTS 时丢掉麦克风输入
            # ===============================================================
            if ENABLE_ECHO_GUARD:
                speaking = was_speaking
                if now >= next_speaking_poll:
                    speaking = pet_is_speaking()
                    next_speaking_poll = now + SPEAKING_POLL_INTERVAL

                    if speaking != was_speaking:
                        # 开始 / 结束说话时都把 VAD 里的残留音频丢掉
                        reset_vad()
                        clear_wake_buffer()
                        if state is State.IDLE:
                            # 赛莲自己的 TTS 不能喂给 KWS，顺便清掉半截唤醒状态
                            kws.reset_stream(kws_stream)
                        elif state is State.RECORDING:
                            # 问候播完后再给用户完整的录音时间
                            record_started = now
                        elif state is State.FOLLOW_UP:
                            # 回复播完后重新开始计 5 秒
                            last_activity = now
                        was_speaking = speaking

                if speaking:
                    if state is State.FOLLOW_UP:
                        last_activity = now
                    continue

            # ===============================================================
            # IDLE：静音门限 + 按需喂 KWS（彻底安静时跳过重复解码，显著省 CPU）
            # ===============================================================
            if state is State.IDLE:
                # 滚动保留最近几秒音频，命中唤醒词后用它做声纹验证
                append_wake_chunk(chunk)

                rms = float(np.sqrt(np.mean(chunk * chunk))) if chunk.size else 0.0
                if rms >= KWS_SILENCE_RMS:
                    kws_active_until = now + KWS_HANGOVER_SEC
                    if not kws_awake:
                        kws_awake = True
                        for pre in idle_preroll:
                            kws_stream.accept_waveform(SAMPLE_RATE, pre)
                        idle_preroll.clear()
                elif now > kws_active_until:
                    if kws_awake:
                        kws.reset_stream(kws_stream)
                        kws_awake = False
                    idle_preroll.append(chunk)
                    continue

                kws_stream.accept_waveform(SAMPLE_RATE, chunk)
                while kws.is_ready(kws_stream):
                    kws.decode_stream(kws_stream)

                hit = kws.get_result(kws_stream)
                if not hit:
                    continue

                print(f"[WAKE] 唤醒成功！命中：{hit}")
                # 命中后必须重置，否则同一段结果会反复返回
                kws.reset_stream(kws_stream)

                # 声纹校验：wake/all 模式在唤醒阶段校验；off 直接放行
                if voiceprint_mode_value != "off":
                    ok, score = verify_voiceprint(voiceprint, get_wake_audio())
                    if voiceprint is not None:
                        print(
                            f"[voiceprint] wake similarity={score:.3f} "
                            f"(mode={voiceprint_mode_value}, "
                            f"threshold={voiceprint['threshold']:.2f})"
                        )
                else:
                    ok = True

                if not ok:
                    print("[REJECT] 声纹不匹配，继续监听")
                    if voiceprint_reply_on_mismatch and voiceprint_mismatch_reply:
                        # 只播报 / 显示，不进入 RECORDING；
                        # 前端收到 event=voiceprint_reject 不会自动弹窗
                        send_to_frontend(
                            voiceprint_mismatch_reply,
                            bypass_llm=True,
                            event="voiceprint_reject",
                            emotion=voiceprint_mismatch_emotion,
                        )
                    clear_wake_buffer()
                    drain_queue(audio_queue)
                    continue

                # 1) 先让前端弹窗 + 本地播报问候（bypassLLM，不消耗 token）
                send_to_frontend(kws_settings["wake_reply"], bypass_llm=True, event="wake")
                # 2) 再播一个唤醒动作
                trigger_action(WAKE_ACTION)

                drain_queue(audio_queue)
                clear_wake_buffer()
                reset_vad()
                record_started = time.monotonic()
                last_activity = record_started
                was_speaking = False
                next_speaking_poll = 0.0

                state = State.RECORDING
                print(f"[fsm] {state.value}：请说话……（静音 {VAD_MIN_SILENCE}s 结束）")
                continue

            # ===============================================================
            # RECORDING / FOLLOW_UP：同一路麦克风喂 VAD
            # ===============================================================
            if state is State.RECORDING or state is State.FOLLOW_UP:
                feed_vad(chunk)

                if vad.empty():
                    if state is State.FOLLOW_UP:
                        # 还在说话就刷新计时；彻底安静超过 60 秒才退出
                        if vad.is_speech_detected():
                            last_activity = now
                        elif now - last_activity >= FOLLOW_UP_SECONDS:
                            timeout_exit(f"{FOLLOW_UP_SECONDS:.0f} 秒内没有新对话")
                        continue

                    # RECORDING：首句一直不说话时用 15 秒兜底
                    if now - record_started < MAX_RECORD_SECONDS:
                        continue
                    print(f"[vad] 超过 {MAX_RECORD_SECONDS:.0f}s，强制结束录音")
                    vad.flush()

                speech = pop_speech(vad)
                if speech.size == 0:
                    # 唤醒后一直没说话也必须发告别语，不能静默回待机
                    timeout_exit("没有检测到有效语音")
                    continue

                reset_vad()

                # 逐句声纹校验只在 mode=all 时启用；
                # mode=wake 时唤醒后不再逐句检查，mode=off 全部放行
                if voiceprint_mode_value == "all":
                    ok, score = verify_voiceprint(voiceprint, speech)
                    if voiceprint is not None:
                        print(
                            f"[voiceprint] utterance similarity={score:.3f} "
                            f"(mode=all, threshold={voiceprint['threshold']:.2f})"
                        )
                    if not ok:
                        # 只丢弃这一句，不回到 IDLE；结束会话只由沉默超时 / 再见触发
                        print("[REJECT] 声纹不匹配，忽略这段语音（保持当前会话）")
                        if state is State.RECORDING:
                            record_started = time.monotonic()
                        else:
                            last_activity = time.monotonic()
                        continue

                # ===========================================================
                # THINKING：ASR 识别
                # ===========================================================
                duration = speech.size / SAMPLE_RATE
                print(f"[fsm] {State.THINKING.value}：录音 {duration:.2f}s，识别中……")
                text = transcribe(asr, speech)
                text = apply_asr_fixups(text, asr_fixups)

                if text:
                    print(f"[asr] {text}")

                    # 无意义的 ASR 结果直接丢弃，不送前端、不触发大模型
                    if is_meaningless_asr(text):
                        print("[asr] 忽略无意义识别，保持当前会话")
                        if state is State.RECORDING:
                            record_started = time.monotonic()
                        else:
                            last_activity = time.monotonic()
                        continue

                    # 需求 4：说“再见 / 拜拜 / 不聊了”主动结束对话
                    if is_exit_command(text, kws_settings["exit_keywords"]):
                        print("[fsm] 退出对话")
                        send_to_frontend(
                            kws_settings["exit_reply"],
                            bypass_llm=True,
                            exit_chat=True,
                            event="exit",
                        )
                        reset_to_idle()
                        continue

                    send_to_frontend(text, event="voice")
                else:
                    print("[asr] 没有识别出文字，保持当前状态")
                    if state is State.RECORDING:
                        record_started = time.monotonic()
                    else:
                        last_activity = time.monotonic()
                    continue

                # 需求 3：识别完不立刻回 IDLE，保持 5 秒连续对话窗口
                state = State.FOLLOW_UP
                last_activity = time.monotonic()
                print(f"[fsm] {state.value}：{FOLLOW_UP_SECONDS:.0f} 秒内可以继续说话……")
                continue


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n[exit] 已手动退出")
