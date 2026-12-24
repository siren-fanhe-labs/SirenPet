"""Diagnostic & streaming-accel prototype for native GPT-SoVITS V2ProPlus CUDA."""
import json
import math
import os
import sys
import time
import wave
from pathlib import Path

PET = Path(__file__).resolve().parents[1]
BASE = Path(sys.executable).resolve().parents[1]
os.chdir(BASE)
sys.path[:0] = [str(BASE), str(BASE / "GPT_SoVITS")]
os.environ.update(
    HF_HUB_OFFLINE="1",
    TRANSFORMERS_OFFLINE="1",
    PATH=str(BASE / "runtime") + os.pathsep + os.environ["PATH"],
)

import numpy as np
import torch
from GPT_SoVITS.TTS_infer_pack.TTS import TTS, TTS_Config
from GPT_SoVITS.Accel.PyTorch.AR.structs import T2SRequest

VOICE = PET / "voices" / "siren"
REF = json.loads((VOICE / "voice.json").read_text(encoding="utf-8"))["ref_audio"]["happy"]
GPT_PATH = VOICE / "native" / "siren_voice_v2-e15.ckpt"
SOVITS_PATH = VOICE / "native" / "siren_voice_v2_e8_s184.pth"
REF_WAV = str((VOICE / REF["path"]).resolve())
REF_TEXT = REF["prompt_text"]

SHORT = "今晚我们去海边散步吧，"
LONG = SHORT + "听听浪花拍打礁石的声音，再一起等天上的星星慢慢亮起来。"


def simulate_underrun(packet_ms: list[int], packet_audio_ms: list[float], lead_ms: float = 200.0):
    """Simulate real-time playback starting at packet_ms[0] + lead_ms."""
    if not packet_ms:
        return {"underruns": 0, "stall_ms": 0}
    play_end = packet_ms[0] + lead_ms + packet_audio_ms[0]
    underruns = 0
    stall_ms = 0.0
    for arr, dur in zip(packet_ms[1:], packet_audio_ms[1:]):
        if arr > play_end:
            underruns += 1
            stall_ms += arr - play_end
            play_end = arr + dur
        else:
            play_end += dur
    return {"underruns": underruns, "stall_ms": round(stall_ms)}


@torch.no_grad()
def run_accel_streaming(engine: TTS, text: str, stream_interval: int = 16, overlap_length: int = 2, save_wav: Path | None = None):
    """Prototype: T2SEngine.stream_generate (CUDA Graph + bg thread) -> VITS decode_streaming (cached ge)."""
    torch.cuda.synchronize()
    t0 = time.perf_counter()

    # 1. Ref cache (already warm after first run)
    if REF_WAV != engine.prompt_cache["ref_audio_path"]:
        engine.set_ref_audio(REF_WAV)
    if engine.prompt_cache["prompt_text"] != REF_TEXT:
        phones, bert_features, norm_text = engine.text_preprocessor.segment_and_extract_feature_for_text(
            REF_TEXT, "zh", engine.configs.version
        )
        engine.prompt_cache.update(
            prompt_text=REF_TEXT, prompt_lang="zh", phones=phones, bert_features=bert_features, norm_text=norm_text
        )
    t_ref = time.perf_counter()

    # Cache sv_emb + ge once per ref_audio_path
    if engine.prompt_cache.get("_cached_ge_path") != REF_WAV:
        spec, audio_tensor = engine.prompt_cache["refer_spec"][0]
        spec = spec.to(dtype=engine.precision, device=engine.configs.device)
        sv_emb = engine.sv_model.compute_embedding3(audio_tensor)
        # Precompute ge inside vits_model once
        v = engine.vits_model
        refer_lengths = torch.LongTensor([spec.size(2)]).to(spec.device)
        from module import commons
        refer_mask = torch.unsqueeze(commons.sequence_mask(refer_lengths, spec.size(2)), 1).to(spec.dtype)
        ge = v.ref_enc(spec[:, :704] * refer_mask, refer_mask)
        if v.is_v2pro:
            ge = v.prelu(ge + v.sv_emb(sv_emb).unsqueeze(-1))
        ge512 = v.ge_to512(ge.transpose(2, 1)).transpose(2, 1) if v.is_v2pro else ge
        engine.prompt_cache["_cached_ge_path"] = REF_WAV
        engine.prompt_cache["_cached_ge"] = ge
        engine.prompt_cache["_cached_ge512"] = ge512
        engine.prompt_cache["_cached_spec"] = spec
        engine.prompt_cache["_cached_sv_emb"] = sv_emb
    ge = engine.prompt_cache["_cached_ge"]
    ge512 = engine.prompt_cache["_cached_ge512"]
    t_ge = time.perf_counter()

    # 2. Text + BERT
    phones_list, bert_features, _ = engine.text_preprocessor.segment_and_extract_feature_for_text(
        text, "zh", engine.configs.version
    )
    all_bert = torch.cat([engine.prompt_cache["bert_features"], bert_features], 1).to(
        dtype=engine.precision, device=engine.configs.device
    )
    all_phones = torch.LongTensor(engine.prompt_cache["phones"] + phones_list).to(engine.configs.device)
    phones_tensor = torch.LongTensor(phones_list).unsqueeze(0).to(engine.configs.device)
    prompt_sem = engine.prompt_cache["prompt_semantic"].unsqueeze(0).to(engine.configs.device)
    t_bert = time.perf_counter()

    # 3. Stream semantic tokens via CUDA Graph T2SEngine
    req = T2SRequest(
        x=[all_phones],
        x_lens=torch.tensor([all_phones.shape[0]], dtype=torch.long),
        prompts=prompt_sem,
        bert_feature=[all_bert],
        valid_length=1,
        top_k=15,
        top_p=1.0,
        temperature=1.0,
        early_stop_num=int(engine.configs.hz * engine.configs.max_sec),
        repetition_penalty=1.35,
        use_cuda_graph=engine.t2s_accel.graph_enabled,
        request_id=f"stream-{time.perf_counter_ns()}",
        stream_interval=stream_interval,
        return_partial=True,
    )

    v = engine.vits_model
    upsample_rate = math.prod(v.upsample_rates) * (2 if v.semantic_frame_rate == "25hz" else 1)
    overlap_size = math.ceil(overlap_length * upsample_rate)

    previous_tokens = []
    last_audio_chunk = None
    last_latent = None
    is_first_chunk = True
    emitted_count = 0

    packet_ms = []
    packet_audio_ms = []
    audio_out = []
    vits_total_ms = 0.0
    t2s_wait_total_ms = 0.0
    total_sem_tokens = 0

    def decode_chunk(sem_chunk: torch.Tensor, is_final: bool):
        nonlocal last_audio_chunk, last_latent, is_first_chunk, vits_total_ms
        tv0 = time.perf_counter()
        previous_tokens.append(sem_chunk)
        full_sem = torch.cat(previous_tokens, dim=-1)
        overlap_len = overlap_length + (10 - sem_chunk.shape[-1]) if (not is_first_chunk and sem_chunk.shape[-1] < 10) else overlap_length

        y_lengths = torch.LongTensor([full_sem.size(1) * 2]).to(full_sem.device)
        text_lengths = torch.LongTensor([phones_tensor.size(-1)]).to(phones_tensor.device)
        quantized = v.quantizer.decode(full_sem.unsqueeze(0))
        if v.semantic_frame_rate == "25hz":
            quantized = torch.nn.functional.interpolate(quantized, size=int(quantized.shape[-1] * 2), mode="nearest")
            res_len = 2 * (sem_chunk.shape[-1] + overlap_len) if not is_first_chunk else None
        else:
            res_len = (sem_chunk.shape[-1] + overlap_len) if not is_first_chunk else None
        ov_frames = last_latent[:, :, -overlap_len * (2 if v.semantic_frame_rate == "25hz" else 1) :] if last_latent is not None else None
        _, m_p, logs_p, y_mask, y_, _ = v.enc_p(
            quantized, y_lengths, phones_tensor, text_lengths, ge512, 1.0,
            result_length=res_len, overlap_frames=ov_frames, padding_length=0,
        )
        z_p = m_p + torch.randn_like(m_p) * torch.exp(logs_p) * 0.5
        z = v.flow(z_p, y_mask, g=ge, reverse=True)
        audio_chunk = v.dec((z * y_mask)[:, :, :], g=ge).detach()[0, 0, :]

        if overlap_len > overlap_length:
            audio_chunk = audio_chunk[-int((overlap_length + sem_chunk.shape[-1]) * upsample_rate) :]
        audio_chunk_ = audio_chunk
        if is_first_chunk and not is_final:
            is_first_chunk = False
            audio_chunk_ = audio_chunk_[:-overlap_size]
        elif is_first_chunk and is_final:
            is_first_chunk = False
        elif not is_first_chunk:
            audio_chunk_ = engine.sola_algorithm([last_audio_chunk, audio_chunk_], overlap_size)
            audio_chunk_ = (
                audio_chunk_[last_audio_chunk.shape[0] - overlap_size : -overlap_size]
                if not is_final
                else audio_chunk_[last_audio_chunk.shape[0] - overlap_size :]
            )
        last_latent = y_
        last_audio_chunk = audio_chunk

        max_a = torch.abs(audio_chunk_).max()
        if max_a > 1:
            audio_chunk_ = audio_chunk_ / max_a
        pcm = (audio_chunk_.cpu().numpy() * 32768).astype(np.int16)
        torch.cuda.synchronize()
        vits_total_ms += (time.perf_counter() - tv0) * 1000.0
        now_ms = round((time.perf_counter() - t0) * 1000)
        packet_ms.append(now_ms)
        packet_audio_ms.append(pcm.size / 32000.0 * 1000.0)
        audio_out.append(pcm)

    t_loop = time.perf_counter()
    for resp in engine.t2s_accel.engine.stream_generate(req):
        t2s_wait_total_ms += (time.perf_counter() - t_loop) * 1000.0
        if resp.exception is not None:
            raise resp.exception
        if not resp.finished:
            tok = resp.tokens[0].to(device=engine.configs.device, dtype=torch.long).unsqueeze(0)
            if tok.numel() > 0:
                emitted_count += tok.shape[-1]
                total_sem_tokens += tok.shape[-1]
                decode_chunk(tok, is_final=False)
        else:
            full_tok = resp.result.result[0]
            rem = full_tok[emitted_count:]
            if rem.numel() > 0:
                tok = rem.to(device=engine.configs.device, dtype=torch.long).unsqueeze(0)
                total_sem_tokens += tok.shape[-1]
                decode_chunk(tok, is_final=True)
            elif last_audio_chunk is not None:
                tail = last_audio_chunk[-overlap_size:]
                pcm = (tail.cpu().numpy() * 32768).astype(np.int16)
                packet_ms.append(round((time.perf_counter() - t0) * 1000))
                packet_audio_ms.append(pcm.size / 32000.0 * 1000.0)
                audio_out.append(pcm)
        t_loop = time.perf_counter()

    total_ms = round((time.perf_counter() - t0) * 1000)
    full_audio = np.concatenate(audio_out).reshape(-1)
    audio_ms = round(full_audio.size / 32000.0 * 1000.0)
    if save_wav is not None:
        save_wav.parent.mkdir(parents=True, exist_ok=True)
        with wave.open(str(save_wav), "wb") as w:
            w.setparams((1, 2, 32000, 0, "NONE", "NONE"))
            w.writeframes(full_audio.tobytes())

    sim = simulate_underrun(packet_ms, packet_audio_ms, lead_ms=200.0)
    return {
        "interval": stream_interval,
        "packets": len(packet_ms),
        "tokens": total_sem_tokens,
        "bert_ms": round((t_bert - t_ge) * 1000),
        "first_ms": packet_ms[0],
        "last_ms": packet_ms[-1],
        "total_ms": total_ms,
        "audio_ms": audio_ms,
        "rtf": round(total_ms / max(1, audio_ms), 3),
        "vits_sum_ms": round(vits_total_ms),
        "t2s_wait_ms": round(t2s_wait_total_ms),
        "underruns_200ms": sim["underruns"],
        "stall_ms": sim["stall_ms"],
        "packet_ms": packet_ms,
    }


def main():
    torch.set_num_threads(4)
    print("GPU:", torch.cuda.get_device_name(), "PyTorch:", torch.__version__, flush=True)
    config = TTS_Config(
        {
            "custom": dict(
                TTS_Config.default_configs["v2ProPlus"],
                device="cuda",
                is_half=True,
                t2s_weights_path=str(GPT_PATH),
                vits_weights_path=str(SOVITS_PATH),
            )
        }
    )
    t_init = time.perf_counter()
    engine = TTS(config)
    print(f"TTS init: {round((time.perf_counter() - t_init) * 1000)} ms", flush=True)

    # Trigger mode=0 once so engine.t2s_accel is initialized and inspect its exact state
    opts0 = dict(
        text=SHORT, text_lang="zh", prompt_lang="zh", prompt_text=REF_TEXT, ref_audio_path=REF_WAV,
        seed=42, text_split_method="cut0", batch_size=1, split_bucket=False, parallel_infer=False,
        return_fragment=False, streaming_mode=False,
    )
    t_w = time.perf_counter()
    for _ in engine.run(opts0):
        pass
    print(f"Warmup mode=0 (incl. CUDA Graph capture + ref): {round((time.perf_counter() - t_w) * 1000)} ms", flush=True)

    accel = engine.t2s_accel
    print(
        "t2s_accel state:",
        json.dumps(
            {
                "exists": accel is not None,
                "backend": getattr(accel, "backend", None),
                "graph_enabled": getattr(accel, "graph_enabled", None),
                "graph_failed": getattr(accel, "graph_failed", None),
                "graph_error": str(getattr(getattr(getattr(accel, "engine", None), "model_runner", None), "graph_error", None)),
            },
            ensure_ascii=False,
        ),
        flush=True,
    )

    # Baseline mode=0 steady-state on LONG
    opts_long = dict(opts0, text=LONG)
    torch.cuda.synchronize()
    t0 = time.perf_counter()
    first_m0 = None
    samples = 0
    for sr, pcm in engine.run(opts_long):
        if first_m0 is None and len(pcm):
            first_m0 = round((time.perf_counter() - t0) * 1000)
        samples += len(pcm)
    tot_m0 = round((time.perf_counter() - t0) * 1000)
    aud_m0 = round(samples / 32000 * 1000)
    print(f"[Baseline mode=0 LONG] first={first_m0}ms total={tot_m0}ms audio={aud_m0}ms rtf={tot_m0/aud_m0:.3f} (empty_cache={tot_m0-first_m0}ms)", flush=True)

    # Warmup accel-streaming once (first decode_streaming call)
    run_accel_streaming(engine, SHORT, stream_interval=16)

    for interval in (16, 24, 32):
        res_s = run_accel_streaming(engine, SHORT, stream_interval=interval)
        print(f"[Accel-Stream SHORT iv={interval}] {json.dumps(res_s, ensure_ascii=False)}", flush=True)
        out_wav = PET / "logs" / f"bench_accel_stream_long_iv{interval}.wav"
        res_l = run_accel_streaming(engine, LONG, stream_interval=interval, save_wav=out_wav)
        print(f"[Accel-Stream LONG  iv={interval}] {json.dumps(res_l, ensure_ascii=False)}", flush=True)


if __name__ == "__main__":
    main()
