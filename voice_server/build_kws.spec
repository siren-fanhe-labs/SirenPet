# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller --onedir spec: voice_server/kws_assistant.py -> voice_server/siren_kws/

模型外置在 models/kws_asr/（不打进 exe，彻底排除个人声纹 my_voice.npy，且免去单文件解压等待）。
"""

from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, collect_submodules

datas = []
binaries = []

for pkg in ("sounddevice", "sherpa_onnx", "soundfile", "pypinyin"):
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
    "pypinyin",
    "kws_keywords",
    "numpy",
    "requests",
    "_sounddevice_data",
    "numpy.core",
    "numpy.core.multiarray",
    "numpy.core._multiarray_umath",
    "numpy.core.numeric",
    "numpy.core.umath",
    "numpy._core.multiarray",
]

a = Analysis(
    ["kws_assistant.py"],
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
    [],
    exclude_binaries=True,
    name="siren_kws",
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
    name="siren_kws",
)
