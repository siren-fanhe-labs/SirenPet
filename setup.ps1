<#
.SYNOPSIS
    SirenPet 一键环境配置与快速上手脚本（Windows PowerShell 5.1+ / 7+）
.DESCRIPTION
    1. 检测 Node.js / Python 环境；
    2. 按需分档安装前端与 Python 依赖（支持国内镜像加速）；
    3. 自动发现并解压默认角色模型 Starter 资源包（SirenPet-starter-assets.zip）；
    4. 无损初始化 config/config.json（支持快捷预设，绝不覆盖已有 API Key）。
#>

[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [ValidateSet("0", "1", "2", "3", "")]
    [string]$Tier = "",
    [switch]$UseMirror,
    [switch]$NoMirror
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppDir = Join-Path $RepoRoot "app"
$ConfigDir = Join-Path $RepoRoot "config"
$ExampleConfig = Join-Path $ConfigDir "config.example.json"
$UserConfig = Join-Path $ConfigDir "config.json"
$ModelDir = Join-Path $RepoRoot "assets\model"
$VenvDir = Join-Path $RepoRoot ".venv"

function Write-Title([string]$Text) {
    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Cyan
    Write-Host "  $Text" -ForegroundColor Cyan
    Write-Host "============================================================" -ForegroundColor Cyan
}

function Write-Step([string]$Text) {
    Write-Host "`n[步骤] $Text" -ForegroundColor Yellow
}

function Write-Ok([string]$Text) {
    Write-Host "  [OK] $Text" -ForegroundColor Green
}

function Write-Warn([string]$Text) {
    Write-Host "  [提示] $Text" -ForegroundColor DarkYellow
}

function Ask-YesNo([string]$Prompt, [bool]$DefaultYes = $true) {
    $hint = if ($DefaultYes) { "[Y/n]" } else { "[y/N]" }
    $ans = Read-Host "$Prompt $hint"
    if ([string]::IsNullOrWhiteSpace($ans)) { return $DefaultYes }
    return ($ans.Trim().ToLower() -in @("y", "yes"))
}

function Resolve-PythonCommand {
    if ($env:SIREN_PYTHON -and (Test-Path $env:SIREN_PYTHON)) {
        return $env:SIREN_PYTHON
    }
    $venvPy = Join-Path $VenvDir "Scripts\python.exe"
    if (Test-Path $venvPy) {
        return $venvPy
    }
    if ($env:CONDA_PREFIX) {
        $condaPy = Join-Path $env:CONDA_PREFIX "python.exe"
        if (Test-Path $condaPy) { return $condaPy }
    }
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return ""
}

function Check-Environment {
    Write-Step "1/5 检测基础运行环境"
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    $pyExe = Resolve-PythonCommand

    if ($nodeCmd) {
        $nodeVer = (& $nodeCmd.Source -v 2>$null)
        Write-Ok "Node.js: $nodeVer ($($nodeCmd.Source))"
    } else {
        Write-Warn "未检测到 Node.js（推荐安装 v20 LTS：https://nodejs.org/）"
    }

    if ($npmCmd) {
        $npmVer = (& $npmCmd.Source -v 2>$null)
        Write-Ok "npm: v$npmVer"
    } else {
        Write-Warn "未检测到 npm"
    }

    if ($pyExe) {
        $pyVer = (& $pyExe --version 2>&1)
        Write-Ok "Python: $pyVer ($pyExe)"
    } else {
        Write-Warn "未检测到 Python（推荐 Python 3.10~3.12：https://www.python.org/ 或 Anaconda/Miniconda）"
    }

    $hasModel = (Test-Path (Join-Path $ModelDir "model.skel")) -and (Test-Path (Join-Path $ModelDir "model.png"))
    if ($hasModel) {
        Write-Ok "默认 Spine 模型已就绪: $ModelDir"
    } else {
        Write-Warn "尚未在 assets\model\ 发现 model.skel / model.png（稍后可自动解压 Starter 资源包）"
    }

    $hasConfig = Test-Path $UserConfig
    if ($hasConfig) {
        Write-Ok "已存在配置文件: $UserConfig"
    } else {
        Write-Warn "尚未创建 config\config.json（稍后自动生成）"
    }

    return @{
        Node = $nodeCmd
        Npm = $npmCmd
        Python = $pyExe
        HasModel = $hasModel
        HasConfig = $hasConfig
    }
}

function Install-StarterAssets {
    Write-Step "4/5 检查默认角色 Spine 模型（assets\model\）"
    $skelPath = Join-Path $ModelDir "model.skel"
    $pngPath = Join-Path $ModelDir "model.png"
    $wardrobePath = Join-Path $ModelDir "wardrobe"
    if ((Test-Path $skelPath) -and (Test-Path $pngPath) -and (Test-Path $wardrobePath)) {
        Write-Ok "已存在默认模型与衣柜皮肤文件，跳过解压。"
        return
    }

    $searchDirs = @($RepoRoot, (Split-Path -Parent $RepoRoot))
    $starterZip = $null
    foreach ($dir in $searchDirs) {
        if (-not $dir -or -not (Test-Path $dir)) { continue }
        $hit = Get-ChildItem -Path $dir -Filter "SirenPet-starter-assets*.zip" -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($hit) {
            $starterZip = $hit.FullName
            break
        }
    }

    if ($starterZip) {
        Write-Host "  发现 Starter 资源包: $starterZip" -ForegroundColor Cyan
        New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null
        $tmpExtract = Join-Path $RepoRoot "build\starter_extract_tmp"
        if (Test-Path $tmpExtract) { Remove-Item -Recurse -Force $tmpExtract }
        Expand-Archive -Path $starterZip -DestinationPath $tmpExtract -Force

        $foundSkel = Get-ChildItem -Path $tmpExtract -Filter "model.skel" -Recurse -File | Select-Object -First 1
        if (-not $foundSkel) {
            $foundSkel = Get-ChildItem -Path $tmpExtract -Filter "*.skel" -Recurse -File | Select-Object -First 1
        }
        if ($foundSkel) {
            $srcDir = $foundSkel.DirectoryName
            # 完整复制包内所有内容（含 wardrobe/ 多皮肤目录），逐项覆盖到 assets\model
            Get-ChildItem -LiteralPath $srcDir -Recurse -Force | ForEach-Object {
                $relative = $_.FullName.Substring($srcDir.Length).TrimStart('\')
                if (-not $relative) { return }
                $target = Join-Path $ModelDir $relative
                if ($_.PSIsContainer) {
                    New-Item -ItemType Directory -Force -Path $target | Out-Null
                } else {
                    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
                    Copy-Item -LiteralPath $_.FullName -Destination $target -Force
                }
            }
            Write-Ok "已自动解压默认角色模型与衣柜皮肤到 $ModelDir"
        } else {
            Write-Warn "压缩包中未找到 .skel 文件，请检查包结构后手动解压到 $ModelDir"
        }
        Remove-Item -Recurse -Force $tmpExtract -ErrorAction SilentlyContinue
        return
    }

    Write-Warn "未检测到默认角色模型，也未在目录中找到 SirenPet-starter-assets.zip。"
    Write-Host "  获取方式：" -ForegroundColor Gray
    Write-Host "    1) 前往 GitHub Releases 下载 SirenPet-starter-assets.zip 并放到本仓库根目录，重新运行本脚本即可自动解压；" -ForegroundColor Gray
    Write-Host "       https://github.com/siren-fanhe-labs/SirenPet/releases/latest" -ForegroundColor Gray
    Write-Host "    2) 或直接将你自己的 Spine 4.1 模型（model.skel / model.atlas / model.png）放入 assets\model\，衣柜皮肤放入 assets\model\wardrobe\<id>\。" -ForegroundColor Gray
}

function Configure-UserJson([string]$SelectedTier) {
    Write-Step "5/5 快速配置 config\config.json"
    if (-not (Test-Path $ExampleConfig)) {
        Write-Warn "缺少模板文件 $ExampleConfig，跳过配置初始化。"
        return
    }

    if (-not (Test-Path $UserConfig)) {
        Copy-Item -Force $ExampleConfig $UserConfig
        Write-Ok "已从模板创建 $UserConfig"
    } else {
        Write-Ok "保留已有配置文件（绝不覆盖已有密钥）: $UserConfig"
    }

    $cfg = Get-Content -Encoding UTF8 -Path $UserConfig -Raw | ConvertFrom-Json

    # 若选择档位 1（极速轻量无本地模型），默认切到 edge_tts 并关闭离线 KWS
    if ($SelectedTier -eq "1") {
        if ($cfg.tts) { $cfg.tts.provider = "edge_tts" }
        if ($cfg.kws) { $cfg.kws.enabled = $false }
    } elseif ($SelectedTier -eq "2") {
        if ($cfg.tts) { $cfg.tts.provider = "genie_onnx" }
        if ($cfg.kws) { $cfg.kws.enabled = $false }
    } elseif ($SelectedTier -eq "3") {
        if ($cfg.tts) { $cfg.tts.provider = "genie_onnx" }
        if ($cfg.kws) { $cfg.kws.enabled = $true }
    }

    $existingKey = if ($cfg.api -and $cfg.api.apiKey) { [string]$cfg.api.apiKey } else { "" }
    if ([string]::IsNullOrWhiteSpace($existingKey)) {
        Write-Host ""
        Write-Host "  选择大模型接口预设（回车默认 DeepSeek，也可留空等启动软件后在图形化弹窗中填写）：" -ForegroundColor Cyan
        Write-Host "    [1] DeepSeek (https://api.deepseek.com / deepseek-chat)"
        Write-Host "    [2] 智谱 GLM (https://open.bigmodel.cn/api/paas/v4 / glm-4-flash)"
        Write-Host "    [3] 硅基流动 (https://api.siliconflow.cn/v1 / Qwen/Qwen2.5-7B-Instruct)"
        Write-Host "    [4] 本地 Ollama (http://127.0.0.1:11434/v1 / qwen2.5:7b，免 Key)"
        Write-Host "    [0] 暂不填写（首次启动桌宠时会自动弹出图形化快速设置窗口）"
        $pChoice = Read-Host "  请选择 [0-4，默认 0]"
        switch ($pChoice.Trim()) {
            "1" { $cfg.api.baseUrl = "https://api.deepseek.com"; $cfg.api.model = "deepseek-chat" }
            "2" { $cfg.api.baseUrl = "https://open.bigmodel.cn/api/paas/v4"; $cfg.api.model = "glm-4-flash" }
            "3" { $cfg.api.baseUrl = "https://api.siliconflow.cn/v1"; $cfg.api.model = "Qwen/Qwen2.5-7B-Instruct" }
            "4" { $cfg.api.baseUrl = "http://127.0.0.1:11434/v1"; $cfg.api.model = "qwen2.5:7b" }
        }
        if ($pChoice.Trim() -in @("1", "2", "3")) {
            $inputKey = Read-Host "  请输入 API Key（直接回车可留空稍后在弹窗中填写）"
            if (-not [string]::IsNullOrWhiteSpace($inputKey)) {
                $cfg.api.apiKey = $inputKey.Trim()
            }
        }
    }

    $jsonText = ($cfg | ConvertTo-Json -Depth 10) + "`n"
    [System.IO.File]::WriteAllText($UserConfig, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
    Write-Ok "配置已保存至 $UserConfig"
}

Write-Title "SirenPet 一键环境配置与快速上手向导"
$envInfo = Check-Environment

if ($CheckOnly) {
    Write-Host "`n[CheckOnly] 仅执行环境自检，未修改任何文件或依赖。" -ForegroundColor Cyan
    exit 0
}

if (-not $envInfo.Node -or -not $envInfo.Npm) {
    Write-Host "`n[错误] 需要先安装 Node.js（推荐 v20 LTS）：https://nodejs.org/" -ForegroundColor Red
    exit 1
}

if ([string]::IsNullOrWhiteSpace($Tier)) {
    Write-Host ""
    Write-Host "请选择 Python 依赖安装档位：" -ForegroundColor Cyan
    Write-Host "  [1] 极速轻量版（Edge-TTS 在线语音，免显卡 / 零本地模型，约 1 分钟装完，推荐新手先试）"
    Write-Host "  [2] 本地离线音色版（Genie ONNX + Windows DirectML GPU 加速，需放置 GenieData 与 voices/）"
    Write-Host "  [3] 全套完整版（本地 ONNX + 离线 KWS 语音唤醒 / ASR / 声纹，需额外放置 models/kws_asr/）"
    Write-Host "  [0] 跳过依赖安装（仅检查解压默认 Spine 模型 + 快速生成 config.json）"
    $Tier = (Read-Host "请输入选项 [0/1/2/3，默认 1]").Trim()
    if ([string]::IsNullOrWhiteSpace($Tier)) { $Tier = "1" }
}

$mirror = $true
if ($NoMirror) {
    $mirror = $false
} elseif (-not $UseMirror -and $Tier -ne "0") {
    $mirror = Ask-YesNo "是否启用国内镜像加速（npmmirror + 清华 PyPI）？" $true
}

if ($Tier -ne "0") {
    Write-Step "2/5 安装 Electron 前端依赖（app/node_modules）"
    Push-Location $AppDir
    try {
        if ($mirror) {
            $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
            & npm install --registry=https://registry.npmmirror.com
        } else {
            & npm install
        }
        if ($LASTEXITCODE -ne 0) { throw "npm install 失败（exit=$LASTEXITCODE）" }
        Write-Ok "前端依赖安装完成。"
    } finally {
        Pop-Location
    }

    Write-Step "3/5 配置 Python 环境并安装档位 $Tier 依赖"
    $targetPy = Resolve-PythonCommand
    if (-not $targetPy) {
        Write-Host "`n[错误] 未检测到 Python，请先安装 Python 3.10~3.12 后重试。" -ForegroundColor Red
        exit 1
    }

    if (-not $env:CONDA_PREFIX -and -not (Test-Path (Join-Path $VenvDir "Scripts\python.exe"))) {
        Write-Host "  正在创建独立虚拟环境 .venv ..." -ForegroundColor Cyan
        & $targetPy -m venv $VenvDir
        if ($LASTEXITCODE -ne 0) { throw "创建 .venv 失败" }
        $targetPy = Join-Path $VenvDir "Scripts\python.exe"
    }
    Write-Ok "使用 Python: $targetPy"

    $pipArgs = @("-m", "pip", "install")
    if ($mirror) {
        $pipArgs += @("-i", "https://pypi.tuna.tsinghua.edu.cn/simple")
    }

    & $targetPy @($pipArgs + @("-r", (Join-Path $RepoRoot "requirements.txt"), "av"))
    if ($LASTEXITCODE -ne 0) { throw "安装基础语音网关依赖失败" }

    if ($Tier -eq "2" -or $Tier -eq "3") {
        & $targetPy @($pipArgs + @("genie-tts", "onnxruntime-directml"))
        if ($LASTEXITCODE -ne 0) {
            Write-Warn "onnxruntime-directml 安装失败，回退安装 CPU 版 onnxruntime==1.22.1 ..."
            & $targetPy @($pipArgs + @("genie-tts", "onnxruntime==1.22.1"))
            if ($LASTEXITCODE -ne 0) { throw "安装 Genie ONNX 依赖失败" }
        }
    }

    if ($Tier -eq "3") {
        & $targetPy @($pipArgs + @("sherpa-onnx", "sounddevice", "soundfile", "numpy", "requests", "pypinyin"))
        if ($LASTEXITCODE -ne 0) { throw "安装离线 KWS 语音助手依赖失败" }
    }
    Write-Ok "Python 依赖安装完成。"
} else {
    Write-Step "2-3/5 已选择跳过依赖安装"
}

Install-StarterAssets
Configure-UserJson -SelectedTier $Tier

$finalPy = Resolve-PythonCommand
Write-Title "配置完成！可以启动 SirenPet 啦 🫧"
Write-Host "启动命令（PowerShell）：" -ForegroundColor Cyan
if ($finalPy) {
    Write-Host "  `$env:SIREN_PYTHON = `"$finalPy`"" -ForegroundColor White
}
Write-Host "  cd `"$AppDir`"" -ForegroundColor White
Write-Host "  npm start" -ForegroundColor White
Write-Host ""
Write-Host "提示：首次启动若尚未填 API Key，桌宠会自动弹出图形化「快速设置」窗口；平时也可右键桌宠 →「快速设置…」随时修改。" -ForegroundColor Gray
