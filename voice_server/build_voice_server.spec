# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller --onedir spec: voice_server/server.py -> siren_voice_server/

为什么改为 --onedir 且不内置 voices/ 与 GenieData/：
1. 免去 onefile 每次启动解压 472MB 的漫长等待，冷启动从几十秒降到数秒；
2. 音色包放在外部 voices/<id>/ 目录，右键菜单可直接热切换，无需重新打包 exe。

构建命令（在 voice_server 所在仓库根目录执行）：
    pyinstaller voice_server/build_voice_server.spec --noconfirm --distpath voice_server --workpath build/voice_server_work
"""

from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, collect_submodules

datas = [("native_cuda_server.py", ".")]
binaries = []

for pkg in ("g2pM", "jieba", "jieba_fast", "pypinyin", "cn2an", "genie_tts", "huggingface_hub", "onnxruntime", "edge_tts", "certifi"):
    try:
        datas += collect_data_files(pkg)
    except Exception:
        pass

for pkg in ("onnxruntime", "av"):
    try:
        binaries += collect_dynamic_libs(pkg)
    except Exception:
        pass

hiddenimports = []
hiddenimports += collect_submodules("uvicorn")
hiddenimports += [
    "fastapi",
    "starlette",
    "pydantic",
    "httpx",
    "anyio",
    "h11",
    "edge_tts",
    "av",
    "jieba",
    "jieba.posseg",
    "jieba.finalseg",
    "jieba_fast",
    "jieba_fast.posseg",
    "numpy.core",
    "numpy.core.multiarray",
    "numpy.core._multiarray_umath",
    "numpy.core.numeric",
    "numpy.core.umath",
    "numpy._core.multiarray",
    "providers.base",
    "providers.genie_onnx",
    "providers.gpt_sovits",
    "providers.edge_tts_provider",
    "providers.openai_tts",
    "tts_cache",
    "voice_registry",
    "hardware_probe",
    "genie_tts.G2P.Chinese.ChineseG2P",
    "genie_tts.G2P.Chinese.ToneSandhi",
    "genie_tts.G2P.Chinese.CorrectPronunciation",
    "genie_tts.G2P.Chinese.Erhua",
]

a = Analysis(
    ["server.py"],
    pathex=["."],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "nltk",
        "torch",
        "torchaudio",
        "torchvision",
        "matplotlib",
        "IPython",
        "tkinter",
        "PyQt5",
        "PySide6",
        "pandas",
        "jupyter",
        "pytest",
    ],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="siren_voice_server",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="siren_voice_server",
)
