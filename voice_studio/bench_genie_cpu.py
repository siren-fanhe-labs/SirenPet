"""Isolated Genie ONNX CPU thread & stage breakdown benchmark."""
import json
import os
import sys
import time
from pathlib import Path

PET = Path(__file__).resolve().parents[1]
os.environ["GENIE_DATA_DIR"] = str(PET / "GenieData")

import numpy as np
import onnxruntime as ort
import genie_tts as genie
from genie_tts.Core.Inference import tts_client
from genie_tts.GetPhonesAndBert import get_phones_and_bert
from genie_tts.ModelManager import model_manager
from genie_tts.Utils.Shared import context as genie_context

VOICE_DIR = PET / "voices" / "siren"
ONNX_DIR = VOICE_DIR / "onnx"
REF_META = json.loads((VOICE_DIR / "voice.json").read_text(encoding="utf-8"))["ref_audio"]["happy"]
REF_WAV = str((VOICE_DIR / REF_META["path"]).resolve())
REF_TEXT = REF_META["prompt_text"]

TEXT_11 = "今晚我们去海边散步吧。"
TEXT_38 = "今晚我们去海边散步吧，听听浪花拍打礁石的声音，再一起等天上的星星慢慢亮起来。"

_ORIG_SESSION = ort.InferenceSession
_ACTIVE_INTRA = 0
_ACTIVE_INTER = 1


def _patched_session(*args, **kwargs):
    opts = kwargs.get("sess_options")
    if opts is None:
        opts = ort.SessionOptions()
        if _ACTIVE_INTRA > 0:
            opts.intra_op_num_threads = _ACTIVE_INTRA
        if _ACTIVE_INTER > 0:
            opts.inter_op_num_threads = _ACTIVE_INTER
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        kwargs["sess_options"] = opts
    return _ORIG_SESSION(*args, **kwargs)


ort.InferenceSession = _patched_session
import genie_tts.ModelManager as mm_mod
mm_mod.InferenceSession = _patched_session


def run_timed_tts(text: str, character: str = "siren"):
    model = model_manager.get(character)
    prompt = genie_context.current_prompt_audio
    prompt.update_global_emb(prompt_encoder=model.PROMPT_ENCODER)

    t0 = time.perf_counter()
    text_seq, text_bert = get_phones_and_bert("。" + text, language="zh")
    t1 = time.perf_counter()

    x, prompts = model.T2S_ENCODER.run(
        None,
        {
            "ref_seq": prompt.phonemes_seq,
            "text_seq": text_seq,
            "ref_bert": prompt.text_bert,
            "text_bert": text_bert,
            "ssl_content": prompt.ssl_content,
        },
    )
    t2 = time.perf_counter()

    y, y_emb, *pkv = model.T2S_FIRST_STAGE_DECODER.run(None, {"x": x, "prompts": prompts})
    t3 = time.perf_counter()

    input_names = [inp.name for inp in model.T2S_STAGE_DECODER.get_inputs()]
    steps = 0
    for idx in range(500):
        feed = {n: d for n, d in zip(input_names, [y, y_emb, *pkv])}
        outputs = model.T2S_STAGE_DECODER.run(None, feed)
        y, y_emb, stop_cond, *pkv = outputs
        steps = idx + 1
        if stop_cond:
            break
    t4 = time.perf_counter()

    y[0, -1] = 0
    sem = np.expand_dims(y[:, -steps:], axis=0)
    eos = np.where(sem >= 1024)
    if len(eos[0]) > 0:
        sem = sem[..., : eos[-1][0]]

    wav = model.VITS.run(
        None,
        {
            "text_seq": text_seq,
            "pred_semantic": sem,
            "ge": prompt.global_emb,
            "ge_advanced": prompt.global_emb_advanced,
        },
    )[0]
    t5 = time.perf_counter()

    audio_ms = wav.size / 32000.0 * 1000.0
    total_ms = (t5 - t0) * 1000.0
    return {
        "g2p_ms": round((t1 - t0) * 1000),
        "enc_ms": round((t2 - t1) * 1000),
        "first_dec_ms": round((t3 - t2) * 1000),
        "t2s_loop_ms": round((t4 - t3) * 1000),
        "t2s_steps": steps,
        "ms_per_tok": round((t4 - t3) * 1000 / max(1, steps), 2),
        "vits_ms": round((t5 - t4) * 1000),
        "total_ms": round(total_ms),
        "audio_ms": round(audio_ms),
        "rtf": round(total_ms / max(1.0, audio_ms), 3),
    }


def bench_config(label: str, providers: list[str], intra: int, text: str):
    global _ACTIVE_INTRA
    _ACTIVE_INTRA = intra
    if hasattr(genie, "unload_character"):
        try:
            genie.unload_character("siren")
        except Exception:
            pass
    model_manager.providers = providers
    genie.load_character("siren", str(ONNX_DIR), language="zh")
    genie.set_reference_audio("siren", REF_WAV, REF_TEXT, language="zh")
    # 1 warmup run
    run_timed_tts("你好，", "siren")
    res = run_timed_tts(text, "siren")
    print(f"[{label}] {json.dumps(res, ensure_ascii=False)}", flush=True)
    return res


def main():
    print("ORT available providers:", ort.get_available_providers(), flush=True)
    print("CPU count:", os.cpu_count(), flush=True)
    for intra in (0, 2, 4, 6, 8):
        tag = f"CPU intra={intra or 'default'} (11字)"
        bench_config(tag, ["CPUExecutionProvider"], intra, TEXT_11)
    if "DmlExecutionProvider" in ort.get_available_providers():
        bench_config("DML default (11字)", ["DmlExecutionProvider", "CPUExecutionProvider"], 0, TEXT_11)
        bench_config("DML default (38字)", ["DmlExecutionProvider", "CPUExecutionProvider"], 0, TEXT_38)
    bench_config("CPU intra=4 (38字)", ["CPUExecutionProvider"], 4, TEXT_38)
    bench_config("CPU intra=default (38字)", ["CPUExecutionProvider"], 0, TEXT_38)


if __name__ == "__main__":
    main()
