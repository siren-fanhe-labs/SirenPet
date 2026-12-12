# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller --onefile spec: voice_studio/enroll_voice.py -> voice_studio/siren_enroll.exe

声纹模型外置在 resources/models/kws_asr/voiceprint/（不重复打进 exe，体积小、启动快）。
"""

from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, collect_submodules

datas = []
binaries = []

for pkg in ("sounddevice", "sherpa_onnx", "soundfile"):
    try:
        datas += collect_data_files(pkg)
    except Exception:
        pass
    try:
        binaries += collect_dynamic_libs(pkg)
    except Exception:
        pass

hiddenimports = []
hiddenimports += collect_submodules("sherpa_onnx")
hiddenimports += [
    "sherpa_onnx",
    "sounddevice",
    "soundfile",
    "numpy",
    "_sounddevice_data",
    "numpy.core",
    "numpy.core.multiarray",
    "numpy.core._multiarray_umath",
    "numpy.core.numeric",
    "numpy.core.umath",
    "numpy._core.multiarray",
]

a = Analysis(
    ["enroll_voice.py"],
    pathex=["."],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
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
        "notebook",
        "pytest",
    ],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="siren_enroll",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
)
