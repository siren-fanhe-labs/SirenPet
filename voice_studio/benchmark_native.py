"""Native Siren V2ProPlus benchmark. Run with the GPT-SoVITS bundle's runtime."""
import json, os, sys, time, wave
from pathlib import Path

pet = Path(__file__).resolve().parents[1]
base = Path(sys.executable).resolve().parents[1]
assert (base / 'GPT_SoVITS/TTS_infer_pack/TTS.py').exists(), 'Use the bundled runtime/python.exe'
os.chdir(base)
sys.path[:0] = [str(base), str(base/'GPT_SoVITS')]
os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', PATH=str(base/'runtime')+os.pathsep+os.environ['PATH'])
out = pet/'logs'/('native-'+time.strftime('%Y%m%d-%H%M%S'))
out.mkdir(parents=True)
print(out, flush=True)
import torch
import numpy as np
from GPT_SoVITS.TTS_infer_pack.TTS import TTS, TTS_Config

voice = pet/'voices/siren'
ref = json.loads((voice/'voice.json').read_text(encoding='utf8'))['ref_audio']['happy']
gpt = voice/'native/siren_voice_v2-e15.ckpt'
sovits = voice/'native/siren_voice_v2_e8_s184.pth'
if not gpt.is_file() or not sovits.is_file() or not torch.cuda.is_available():
    raise RuntimeError('Missing weights or CUDA')
torch.set_num_threads(4)
config = TTS_Config({'custom':dict(TTS_Config.default_configs['v2ProPlus'],device='cuda',is_half=True,
    t2s_weights_path=str(gpt), vits_weights_path=str(sovits))})
config.configs_path = str(out/'bench.yaml')
print(torch.cuda.get_device_name(), torch.__version__,flush=True)
engine = TTS(config)
assert config.version=='v2ProPlus' and Path(config.t2s_weights_path)==gpt and Path(config.vits_weights_path)==sovits
rows=[]
def test(label,text,mode):
    opts=dict(text=text,text_lang='zh',prompt_lang='zh',prompt_text=ref['prompt_text'],
        ref_audio_path=str(voice/ref['path']),seed=42,text_split_method='cut0',batch_size=1,
        split_bucket=False,parallel_infer=False,return_fragment=False,streaming_mode=mode!=0,
        min_chunk_length=16,fixed_length_chunk=mode==3,fragment_interval=0.1)
    chunks=[]
    times=[]
    samples=0
    ready=None
    torch.cuda.synchronize()
    t=time.perf_counter()
    for rate,pcm in engine.run(opts):
        ms=round((time.perf_counter()-t)*1000)
        if not len(pcm):continue
        assert rate==32000 and pcm.dtype==np.int16
        times.append(ms)
        chunks.append(pcm.copy())
        samples+=pcm.size
        if ready is None and samples>=rate*.16:ready=ms
    elapsed=round((time.perf_counter()-t)*1000)
    audio=np.concatenate(chunks).reshape(-1)
    active=np.flatnonzero(np.abs(audio.astype(np.int32))>220)
    assert len(active)>100
    with wave.open(str(out/(label+'.wav')),'wb') as w:
        w.setparams((1,2,rate,0,'NONE','NONE'))
        w.writeframes(audio.tobytes())
    row=dict(label=label,mode=mode,text=text,packets=len(times),first_ms=times[0],ready_ms=ready,
        onset_ms=round(active[0]*1000/rate),last_ms=times[-1],total_ms=elapsed,
        audio_ms=round(samples*1000/rate),rtf=round(elapsed*rate/1000/samples,3),
        peak_MiB=round(torch.cuda.max_memory_allocated()/1048576),packet_ms=times)
    rows.append(row)
    (out/'results.json').write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding='utf8')
    print('BENCH',row,flush=True)
short='今晚我们去海边散步吧，'
long=short+'听听浪花拍打礁石的声音，再一起等天上的星星慢慢亮起来。'
test('warmup',short,3)
for r in (1,2):
    for m in (0,2,3):
        test(f'long-{m}-{r}',long,m)
    test(f'short-3-{r}',short,3)
