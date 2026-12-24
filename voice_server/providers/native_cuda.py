"""Local CUDA backend for the standalone GPU build."""
import asyncio
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from providers.base import BaseTTSProvider, make_wav_header

class NativeCudaProvider(BaseTTSProvider):
    name = "native_cuda"
    sample_rate = 32000

    def __init__(self, config):
        super().__init__(config)
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.engine = None

    def load(self, voice):
        if not voice or not voice.has_native:
            raise RuntimeError("Missing native voice weights")
        base = Path(sys.executable).resolve().parents[1]
        os.chdir(base)
        sys.path[:0] = [str(base), str(base/'GPT_SoVITS')]
        os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
                          PATH=str(base/'runtime')+os.pathsep+os.environ['PATH'])
        import torch
        from GPT_SoVITS.TTS_infer_pack.TTS import TTS, TTS_Config
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA unavailable")
        torch.set_num_threads(4)
        cfg = TTS_Config({'custom':dict(TTS_Config.default_configs['v2ProPlus'],device='cuda',is_half=True,
            t2s_weights_path=str(voice.native_ckpt), vits_weights_path=str(voice.native_pth))})
        cfg.configs_path = str(Path(os.environ['SIREN_CONFIG_PATH']).with_name('native_cuda.yaml'))
        self.engine = TTS(cfg)
        if cfg.version != 'v2ProPlus' or Path(cfg.t2s_weights_path)!=voice.native_ckpt or Path(cfg.vits_weights_path)!=voice.native_pth:
            raise RuntimeError("Voice model mismatch")
        self.active_voice = voice
        print('[CUDA]',torch.cuda.get_device_name(), 'warming up',flush=True)
        if not any(len(b)>0 and max(b)>0 for b in list(self.generate('你好，今天过得怎么样？','happy'))):
            raise RuntimeError('Empty warmup')

    async def startup(self, voice=None):
        await asyncio.get_running_loop().run_in_executor(self.pool,self.load,voice)

    async def switch_voice(self, voice):
        if voice.id != self.active_voice.id:
            raise RuntimeError("GPU preview uses the bundled Siren voice")

    def generate(self,text,emotion):
        path,prompt=self.active_voice.resolve_ref(emotion)
        opts=dict(text=text,text_lang='zh',prompt_lang='zh',prompt_text=prompt,
                  ref_audio_path=path,seed=42,text_split_method='cut5' if len(text)>65 else 'cut0',
                  batch_size=1,split_bucket=False,parallel_infer=False,return_fragment=False,
                  streaming_mode=True,min_chunk_length=16,fixed_length_chunk=True,fragment_interval=0.1)
        start=time.perf_counter()
        first=True
        for rate,pcm in self.engine.run(opts):
            if rate!=32000 or str(pcm.dtype)!='int16':
                raise RuntimeError('Unexpected GPU output format')
            if pcm.size:
                if first:
                    print('[CUDA] first PCM %.3fs' % (time.perf_counter()-start),flush=True)
                    first=False
                yield pcm.tobytes()

    async def synthesize_stream(self,req):
        loop=asyncio.get_running_loop()
        blocks=self.generate(req.text,req.emotion or self.active_voice.default_emotion)
        try:
            yield make_wav_header(sample_rate=self.sample_rate)
            while True:
                data=await loop.run_in_executor(self.pool,next,blocks,None)
                if data is None:
                    break
                yield data
        finally:
            self.pool.submit(blocks.close)

    async def shutdown(self):
        self.pool.shutdown(wait=False)
