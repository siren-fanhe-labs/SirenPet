<#
.SYNOPSIS
    SirenPet GPU 与 Python 运行环境自检脚本。

.DESCRIPTION
    1. 通过 nvidia-smi 检测本机显卡型号、显存与 Compute Capability（SM），
       判断属于 RTX 50 系（Blackwell, SM 12.x）还是非 50 系，并给出匹配的
       GPT-SoVITS（cu128 / cu118）与 onnxruntime 安装建议。
    2. 检查指定（或当前 PATH）Python 环境中已安装的核心依赖状态：
       fastapi / uvicorn / httpx / edge_tts / onnxruntime / genie_tts / sherpa_onnx / torch。

.PARAMETER PythonExe
    要检测的 Python 可执行文件路径，默认优先读取环境变量 SIREN_PYTHON，否则使用 PATH 中的 python。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\voice_studio\setup_gpu.ps1
    powershell -ExecutionPolicy Bypass -File .\voice_studio\setup_gpu.ps1 -PythonExe "D:\envs\sirenpet\python.exe"
#>
param(
    [string]$PythonExe = $(if ($env:SIREN_PYTHON) { $env:SIREN_PYTHON } else { 'python' })
)

$ErrorActionPreference = 'Stop'

function Get-GpuInfo {
    $list = @()
    try {
        $raw = & nvidia-smi --query-gpu=name,compute_cap,memory.total --format=csv,noheader,nounits 2>$null
        foreach ($line in $raw) {
            $line = $line.Trim()
            if (-not $line) { continue }
            $parts = $line -split '\s*,\s*'
            if ($parts.Count -ge 2) {
                $list += [pscustomobject]@{
                    Name    = $parts[0].Trim()
                    Compute = [double]$parts[1].Trim()
                    Memory  = if ($parts.Count -ge 3) { [int]$parts[2].Trim() } else { 0 }
                }
            }
        }
    } catch {
        # 无 NVIDIA 显卡或未安装驱动时正常降级
    }
    return $list
}

function Test-Blackwell($gpus) {
    foreach ($g in $gpus) {
        if ($g.Compute -ge 12.0) { return $true }
        if ($g.Name -match 'RTX\s*50|B100|B200|RTX\s*PRO\s*6') { return $true }
    }
    return $false
}

Write-Host ''
Write-Host '=== 1. GPU 检测 ===' -ForegroundColor Cyan
$gpus = @(Get-GpuInfo)
if ($gpus.Count -eq 0) {
    Write-Host '  未检测到 NVIDIA 显卡（或 nvidia-smi 不可用）。' -ForegroundColor Yellow
    Write-Host '  建议：' -ForegroundColor Green
    Write-Host '    - 在线语音：使用 edge_tts / openai_tts（零本地算力要求）'
    Write-Host '    - 离线 ONNX：pip install genie-tts onnxruntime==1.22.1（CPU 模式）'
} else {
    foreach ($g in $gpus) {
        Write-Host ("  {0}  |  SM {1:N1}  |  {2} MB" -f $g.Name, $g.Compute, $g.Memory)
    }
    if (Test-Blackwell $gpus) {
        Write-Host '  判定：RTX 50 系（Blackwell, SM 12.x）' -ForegroundColor Green
        Write-Host '    - GPT-SoVITS 训练/原生推理：必须使用 cu128（PyTorch 2.7+ / CUDA 12.8+）'
        Write-Host '    - 离线 ONNX（Genie）：pip install genie-tts onnxruntime==1.22.1（或 onnxruntime-directml）'
    } else {
        Write-Host '  判定：非 50 系 NVIDIA 显卡（RTX 20/30/40 等）' -ForegroundColor Green
        Write-Host '    - GPT-SoVITS 训练/原生推理：推荐 cu118 或 cu128 整合包'
        Write-Host '    - 离线 ONNX（Genie）：pip install genie-tts onnxruntime==1.22.1（GPU 可选 onnxruntime-directml）'
    }
}

Write-Host ''
Write-Host "=== 2. Python 依赖检查 ($PythonExe) ===" -ForegroundColor Cyan
$probeCode = @'
import importlib, sys
print(f"  Python: {sys.version.split()[0]} ({sys.executable})")
mods = [
    ("fastapi", "统一语音网关"),
    ("uvicorn", "统一语音网关"),
    ("httpx", "HTTP 代理/OpenAI TTS"),
    ("edge_tts", "在线 Edge-TTS"),
    ("av", "Edge-TTS MP3 解码(或安装 ffmpeg)"),
    ("onnxruntime", "离线 ONNX 推理"),
    ("genie_tts", "Genie ONNX TTS 引擎"),
    ("sherpa_onnx", "可选语音唤醒/ASR/声纹"),
    ("sounddevice", "可选麦克风录音/唤醒"),
    ("torch", "可选 PyTorch/训练"),
]
for name, desc in mods:
    try:
        m = importlib.import_module(name)
        ver = getattr(m, "__version__", "installed")
        extra = ""
        if name == "torch":
            extra = f" (cuda={getattr(m.version, 'cuda', None)})"
        elif name == "onnxruntime":
            extra = f" (providers={m.get_available_providers()})"
        print(f"  [OK]   {name:<14} {ver}{extra}  -- {desc}")
    except Exception:
        print(f"  [--]   {name:<14} 未安装  -- {desc}")
'@

$tmpPy = [System.IO.Path]::ChangeExtension([System.IO.Path]::GetTempFileName(), '.py')
try {
    [System.IO.File]::WriteAllText($tmpPy, $probeCode, (New-Object System.Text.UTF8Encoding($false)))
    & $PythonExe $tmpPy
} catch {
    Write-Host "  [ERR] 无法执行 $PythonExe : $($_.Exception.Message)" -ForegroundColor Red
} finally {
    Remove-Item -LiteralPath $tmpPy -ErrorAction SilentlyContinue
}
Write-Host ''
