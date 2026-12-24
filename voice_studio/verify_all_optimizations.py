"""End-to-end verification for Track 1 (Native CUDA auto-launch) and Track 2 (Genie Hybrid DML+CPU)."""
import asyncio
import json
import sys
import time
from pathlib import Path

PET = Path(__file__).resolve().parents[1]
VOICE_SERVER = PET / "voice_server"
if str(VOICE_SERVER) not in sys.path:
    sys.path.insert(0, str(VOICE_SERVER))

from hardware_probe import classify_gpu, probe_system
from providers.base import TTSRequest
from providers.genie_onnx import GenieOnnxProvider
from providers.gpt_sovits import GptSovitsProvider
from voice_registry import VoiceRegistry

SHORT = "今晚我们去海边散步吧。"
LONG = "今晚我们去海边散步吧，听听浪花拍打礁石的声音，再一起等天上的星星慢慢亮起来。"


def verify_gpu_matrix():
    print("=== 1. Hardware Probe Matrix ===", flush=True)
    cases = [
        ("NVIDIA GeForce RTX 5060 Laptop GPU", 12.0, 8151, True, True, 16, "blackwell", "cu128"),
        ("NVIDIA GeForce RTX 3060", 8.6, 12288, True, True, 16, "ada_ampere", "cu118"),
        ("NVIDIA GeForce RTX 3060 Laptop GPU", 8.6, 6144, True, True, 16, "ada_ampere", "cu118"),
        ("NVIDIA GeForce RTX 3050 Laptop GPU", 8.6, 4096, True, True, 24, "ada_ampere", "cu118"),
        ("NVIDIA GeForce RTX 2060", 7.5, 6144, True, True, 24, "turing_rtx", "cu118"),
        ("NVIDIA GeForce GTX 1660 Ti", 7.5, 6144, True, False, 24, "turing_gtx16", "cu118"),
        ("NVIDIA GeForce GTX 1050", 6.1, 2048, False, True, 24, "legacy", "cu118"),
    ]
    for name, cc, vram, sup, half, iv, tier, ctier in cases:
        g = classify_gpu(name, cc, vram)
        assert g.cuda_streaming_supported == sup, (name, g)
        assert g.recommended_is_half == half, (name, g)
        assert g.recommended_stream_interval == iv, (name, g)
        assert g.arch_tier == tier, (name, g)
        assert g.recommended_cuda_tier == ctier, (name, g)
    hw = probe_system(PET)
    print("GPU classification assertions PASSED (7/7).", flush=True)
    print("Local machine probe:", json.dumps(hw, ensure_ascii=False), flush=True)
    assert hw["native_cuda_ready"], "Expected local RTX 5060 + cu128 runtime to be ready"


async def verify_genie_hybrid(pack):
    print("\n=== 2. Genie ONNX Hybrid DML+CPU ===", flush=True)
    cfg = {"tts": {"device": "auto", "voice": "siren", "text_lang": "zh"}}
    provider = GenieOnnxProvider(cfg, PET)
    await provider.startup(pack)
    print("Genie status:", json.dumps(provider.status_info(), ensure_ascii=False), flush=True)
    ref_path, prompt_text = pack.resolve_ref("happy")

    for label, text in (("11字", SHORT), ("38字", LONG)):
        req = TTSRequest(text=text, ref_audio_path=ref_path, prompt_text=prompt_text, emotion="happy", voice=pack)
        t0 = time.perf_counter()
        first_pcm_ms = None
        pcm_bytes = 0
        async for chunk in provider.synthesize_stream(req):
            if chunk.startswith(b"RIFF") and len(chunk) == 44:
                continue
            if first_pcm_ms is None:
                first_pcm_ms = round((time.perf_counter() - t0) * 1000)
            pcm_bytes += len(chunk)
        total_ms = round((time.perf_counter() - t0) * 1000)
        audio_ms = round(pcm_bytes / 2 / 32000 * 1000)
        print(
            f"[Genie Hybrid {label}] first_pcm={first_pcm_ms}ms total={total_ms}ms "
            f"audio={audio_ms}ms rtf={total_ms / max(1, audio_ms):.3f}",
            flush=True,
        )
    await provider.shutdown()


async def verify_native_cuda_provider(pack):
    print("\n=== 3. GptSovitsProvider Auto-Launch Native CUDA Streaming ===", flush=True)
    cfg = {
        "tts": {
            "provider": "gpt_sovits",
            "voice": "siren",
            "gpt_sovits": {
                "upstream_url": "http://127.0.0.1:9891/tts",
                "auto_launch": True,
            },
        }
    }
    provider = GptSovitsProvider(cfg, PET)
    try:
        t_start = time.perf_counter()
        await provider.startup(pack)
        print(
            f"Auto-launch ready in {round((time.perf_counter() - t_start) * 1000)}ms | "
            f"status={json.dumps(provider.status_info(), ensure_ascii=False)}",
            flush=True,
        )
        ref_path, prompt_text = pack.resolve_ref("happy")
        for label, text in (("11字", SHORT), ("38字", LONG)):
            req = TTSRequest(text=text, ref_audio_path=ref_path, prompt_text=prompt_text, emotion="happy", voice=pack)
            t0 = time.perf_counter()
            first_pcm_ms = None
            pcm_bytes = 0
            chunks = 0
            async for chunk in provider.synthesize_stream(req):
                if chunks == 0 and chunk.startswith(b"RIFF"):
                    chunk = chunk[44:]
                if not chunk:
                    continue
                chunks += 1
                if first_pcm_ms is None:
                    first_pcm_ms = round((time.perf_counter() - t0) * 1000)
                pcm_bytes += len(chunk)
            total_ms = round((time.perf_counter() - t0) * 1000)
            audio_ms = round(pcm_bytes / 2 / 32000 * 1000)
            print(
                f"[Native CUDA HTTP {label}] first_pcm={first_pcm_ms}ms total={total_ms}ms "
                f"audio={audio_ms}ms rtf={total_ms / max(1, audio_ms):.3f}",
                flush=True,
            )
    finally:
        await provider.shutdown()
        print("Native CUDA managed child cleanly shut down.", flush=True)


async def main():
    verify_gpu_matrix()
    reg = VoiceRegistry([PET / "voices"])
    pack = reg.get("siren")
    assert pack is not None and pack.has_onnx and pack.has_native
    await verify_genie_hybrid(pack)
    await verify_native_cuda_provider(pack)


if __name__ == "__main__":
    asyncio.run(main())
