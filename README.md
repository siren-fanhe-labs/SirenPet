# SirenPet

> 本人纯正赛莲厨 🫧！本项目基于《胜利女神：妮姬 / 新的希望》（**GODDESS OF VICTORY: NIKKE**）中的「小美人鱼」**赛莲（Siren）**制作，希望能把温柔又坚定的她带到桌面上陪你聊天；同时底层已完整解耦，换上你喜欢的 Spine 4.1 模型与自制音色包，也能轻松改造成任何你的本命角色！

轻量级 **Electron + Spine 4.1 AI 桌面宠物**，支持流式对话、按天长期日记记忆、情绪表情与音色联动（含右键可选情绪徽标）、**4 种可热切换 TTS 语音引擎**、**即插即用外置音色包**、可选离线语音唤醒（KWS / VAD / ASR / 声纹校验）以及独立的 **Voice Studio 音色工坊**。

> **不想自己配环境？** 直接前往本仓库右侧 **[Releases](../../releases)** 下载最新 Windows 开箱即用整合包（**`SirenPet-v1.2.1-win-x64.zip`**）：解压双击 `SirenPet.exe`，首次启动会自动弹出图形化**「设置中心」**窗口，填入自己的大模型 `apiKey`（或切到本地 Ollama）即可立刻开聊！
>
> **想克隆源码自己折腾 / 二创？** 克隆仓库后直接双击根目录 **`快速配置.bat`**（或运行 `powershell -ExecutionPolicy Bypass -File .\setup.ps1`），支持分档一键装依赖；默认角色 Spine 模型可在 Releases 下载轻量 **`SirenPet-starter-assets.zip`**（约 6 MB）放到仓库根目录自动解压。

---

## 核心特性

- **透明无边框 Spine 4.1 桌宠**：支持全身 / 半身视角切换、平滑分层动作叠加（思考 / 说话 / 开心 / 委屈 / 生气 / 哭泣）、高 DPI 拖拽防偏移与防触控板误缩放，附带启动加载页（Splash）。
- **SSE 流式对话 + 长期记忆**：兼容 DeepSeek / OpenAI / GLM / SiliconFlow / Ollama 等任意 OpenAI 协议大模型；按句边生成边合成语音，并自动将对话提炼为按天归档的日记（`config/memory.json`）。
- **4 种 TTS 引擎一键热切换**（右键菜单即切即用，无需重启）：
  - `genie_onnx`：本地离线 ONNX（无需 PyTorch，支持 CUDA / DirectML / CPU 自动回退）
  - `gpt_sovits`：本地原生 GPT-SoVITS `api_v2.py` 代理（支持热切 `.ckpt`/`.pth` 权重）
  - `edge_tts`：免本地模型、免显卡的在线轻量引擎（源码克隆后最快 1 分钟出声）
  - `openai_tts`：兼容 OpenAI / SiliconFlow / Kokoro-FastAPI 等 `/v1/audio/speech` 接口
- **即插即用外置音色包（`voices/<id>/`）**：把音色包放进 `voices/` 目录，右键「切换音色」不重启即可热切角色与四情绪参考音频（`happy` / `sad` / `angry` / `neutral`）。
- **独立音色工坊（`voice_studio/`）**：与桌宠运行完全解耦，覆盖「录干声 / 自动切句 → 声纹注册 → 启动训练 → 一键打包标准音色包」。

---

## 图形化设置中心与界面预览（v1.2.0 新增）

右键桌宠 → **设置中心** 即可打开全新 4 标签页图形化面板，绝大部分配置均支持**保存后免重启热生效**：

### 1. 对话与人设
- 支持 DeepSeek / 智谱 GLM / 硅基流动 / OpenAI / 本地 Ollama 一键预设与连通测试；
- 支持自定义角色名、用户称呼、折叠式人设背景编辑，以及 **5 种语言风格**（默认、短句口语、温柔详聊、元气俏皮、**文言简短**）与额外风格补充。

![对话与人设](docs/images/settings-chat.png)

### 2. 语音与设备
- **CPU / GPU 语音模式一键切换**：切 GPU 前自动检测 NVIDIA 显卡架构、驱动版本、本地 CUDA 运行时与模型权重；开机若 GPU 启动失败自动无缝回退 CPU 模式；
- **4 档语音输入模式热切换**：`唤醒词持续监听（KWS，单线程+静音门限超低占用）` / `免唤醒自由对话（VAD 直聊）` / `按住热键说话（PTT · 纯 ASR · 0.6% 单核）` / `关闭语音输入`，支持自定义全局说话热键；
- **播放与麦克风设备热选择**：支持扬声器/耳机与麦克风切换（自动兼容 44.1kHz / 48kHz 麦克风实时重采样）。

![语音与设备](docs/images/settings-voice.png)

### 3. 互动与外观 & 头顶回话气泡
- 所有功能开关统一为直观的绿/灰滑动开关；
- 内置 **3 档离线可爱字体**（默认 / 俏皮 / 可爱，SIL OFL 1.1 开源许可）与 **6 档渲染帧率上限**（`15 省电 / 30 / 60 默认 / 120 / 144 / 不受限`），游戏与直播零负担；
- **独立鼠标穿透头顶回话气泡**：关闭聊天框时仅在赛莲头顶展示回复，支持思考 `•••` 动画、情绪变色、匀速慢滚与听声平滑转身。

![互动与外观](docs/images/settings-interact.png)

![头顶回话气泡](docs/images/reply-bubble.png)

---

## 目录结构

```text
SirenPet/
├── app/                         # Electron 桌宠主进程与渲染层（唯一统一代码）
│   ├── src/                     # main.js / preload.js / pet-core.js / chat.js / spine-player.js
│   ├── index.html / index.css / splash.html
│   └── package.json
├── voice_server/                # 统一语音网关（监听 9880）与可选语音助手
│   ├── server.py                # /health /voices /voice/switch /provider/switch /tts
│   ├── voice_registry.py        # 自动扫描 voices/ 音色包
│   ├── providers/               # genie_onnx / gpt_sovits / edge_tts / openai_tts
│   ├── kws_assistant.py         # 可选离线唤醒 / VAD / SenseVoice ASR / 声纹验证
│   └── build_voice_server.spec  # --onedir 轻量化打包配置（模型外置）
├── voice_studio/                # 独立音色工坊（录音、切分、声纹、训练、打包）
│   ├── record_dataset.py        # 录 4 情绪参考音频 / 长录音自动静音切分生成 .list
│   ├── enroll_voice.py          # 声纹注册（核心语句引导 + 余弦质量自检）
│   ├── train_launcher.py        # 自动识别显卡与 cu118/cu128 拉起 GPT-SoVITS WebUI
│   ├── convert_to_onnx.py       # GPT-SoVITS V2/V2ProPlus -> Genie ONNX 转换
│   ├── pack_voice.py            # 一键打包标准 voices/<id>/ 音色包（可选导出 zip）
│   ├── setup_gpu.ps1            # Windows 显卡 SM 与 Python 依赖自检脚本
│   └── README.md                # 音色制作全流程手册
├── voices/                      # 外置音色包目录（不进 Git）
│   └── _template/voice.json     # 标准音色包清单模板
├── config/
│   └── config.example.json      # 脱敏配置模板（首次启动自动复制生成 config.json）
├── assets/model/                # Spine 4.1 模型放置目录（不进 Git）
├── requirements.txt
└── LICENSE
```

---

## 环境配置指南（从源码运行）

> **推荐偷懒方式**：双击仓库根目录的 **`快速配置.bat`**（或运行 `powershell -ExecutionPolicy Bypass -File .\setup.ps1`），即可自动检测 Node/Python、启用国内镜像按档安装依赖、自动解压同目录的 `SirenPet-starter-assets.zip` 并生成 `config/config.json`。如需手动安装，请看下方详细步骤。

### 从 git clone 开始：最简配置流程

```powershell
git clone https://github.com/siren-fanhe-labs/SirenPet.git
cd SirenPet
git checkout develop    # 或切换到目标版本分支，如 release/v1.1.1
```

**0. 前置安装**
- **Node.js 20 LTS**
- **Python 3.10 ~ 3.12**（尽量别用 3.14，也不要用 Anaconda base 环境）
  - 推荐新建独立环境：`conda create -n sirenpet python=3.11 -y`，然后 `conda activate sirenpet`
  - 如果没有激活任何 Conda 环境，配置脚本会自动在仓库根目录创建 `.venv`

**1. 准备默认 Spine 模型（二选一）**
- 前往 Releases 下载 `SirenPet-starter-assets.zip` 放到仓库根目录（脚本会自动解压到 `assets/model/`）
- 或把你自己的 Spine 4.1 模型（`model.skel` / `model.atlas` / `model.png` / 可选 `_icon.png`）放入 `assets/model/`

**2. 双击 `快速配置.bat`（或运行 `powershell -ExecutionPolicy Bypass -File .\setup.ps1`）**

按提示选择国内镜像和安装档位：
- **档位 `1`（最省事，推荐先试）**：安装 `edge_tts` 在线语音，免显卡、免本地模型；脚本会自动把 `tts.provider` 设为 `edge_tts` 并关闭 KWS
- **档位 `2`**：本地离线 ONNX（`genie_onnx`），需额外准备 `GenieData/` 与 `voices/siren/`（Git 不包含，可从完整 Release 整合包复制或自行准备）
- **档位 `3`**：本地 ONNX + 离线语音唤醒，还需准备 `models/kws_asr/` 以及麦克风
- **档位 `0`**：跳过依赖安装，只解压模型并生成配置
- 大模型预设可先选 `0` 留空，首次启动时会弹出图形化「快速设置」窗口

脚本会自动完成：检测 Node/Python → `npm install` → 创建 `.venv` 或使用当前 Conda → 安装依赖（含 `av`；档位 2/3 追加对应依赖）→ 解压模型 → 生成 `config/config.json`。

**3. 启动**
```powershell
# 使用 .venv 时设置（如果已在终端激活 Conda 环境，这行可省略）
$env:SIREN_PYTHON = "D:\path\to\SirenPet\.venv\Scripts\python.exe"

cd app
npm start
```

**4. 首次启动**
- 未填写云端 API Key 时会自动弹出「快速设置」：选择 DeepSeek / 智谱 GLM / 硅基流动 / OpenAI / 本地 Ollama 预设，填入 Key，点击「测试连通」，保存后热生效
- 之后右键桌宠可切换语音引擎、音色、视角、KWS 开关等

> 源码模式配置文件位于仓库根目录 `config/config.json`；生成的唤醒词文件位于 `SirenPetData/kws_keywords.txt`；打包版配置文件位于 `SirenPetData/config/config.json`。

#### 手动最小配置（不用脚本）

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt av
copy config\config.example.json config\config.json
# 编辑 config/config.json：tts.provider 改为 edge_tts，kws.enabled 改为 false
# 将 Spine 模型放入 assets\model\
cd app
npm install
$env:SIREN_PYTHON = "D:\path\to\SirenPet\.venv\Scripts\python.exe"
npm start
```

### 前置软件要求
- **操作系统**：Windows 10 / 11（64 位）
- **Node.js**：推荐 **v20 LTS**（用于运行 Electron 前端）
- **Python**：推荐 **3.10 ~ 3.12**（强烈建议使用 Conda 或 `venv` 隔离环境）

### 1. 安装前端依赖（必选）
```powershell
cd app
npm install
# 国内如遇 npm / Electron 下载慢，可临时指定镜像：
# $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
# npm install --registry=https://registry.npmmirror.com
```

### 2. 创建 Python 环境并按需分档安装

推荐先建一个独立虚拟环境（以 Conda 为例；也可用 `python -m venv .venv`）：
```powershell
conda create -n sirenpet python=3.11 -y
conda activate sirenpet
```

根据你的硬件和使用需求，**按下面 4 档按需安装即可，无需全部安装**：

#### 档位 A：极速轻量体验（免显卡 / 零本地模型，使用 `edge_tts` 或 `openai_tts`）
```powershell
pip install -r requirements.txt
# Edge-TTS 输出为 MP3，网关需要 av 或本机 ffmpeg 将其转为 WAV 流：
pip install av
```
> 如遇 pip 下载慢，可追加 `-i https://pypi.tuna.tsinghua.edu.cn/simple`。

#### 档位 B：本地离线克隆音色（`genie_onnx`，推荐）
在档位 A 基础上追加安装 Genie-TTS 与 ONNX Runtime：
```powershell
# CPU 通用版（最稳）
pip install genie-tts onnxruntime==1.22.1

# 如需 Windows GPU 加速（NVIDIA / AMD 通用 DirectML），可改用：
# pip install genie-tts onnxruntime-directml
```
模型与数据放置位置（均被 `.gitignore` 排除）：
- `GenieData/`：放于仓库根目录（包含 `chinese-hubert-base`、`speaker_encoder.onnx`、`G2P`）
- `voices/<音色ID>/`：参考 `voices/_template/voice.json`，包含 `onnx/`（9 件套）与 `ref_audio/`（4 情绪 WAV）

#### 档位 C：可选离线语音唤醒 + ASR 识别 + 声纹校验（`kws_assistant.py`）
如果只需要打字对话可**完全跳过**本档；需要麦克风语音唤醒时安装：
```powershell
pip install sherpa-onnx sounddevice soundfile numpy requests pypinyin
```
并将对应模型放入 `models/kws_asr/`（或通过环境变量 `SIREN_KWS_MODELS_DIR` 指定路径），然后在 `config/config.json` 中将 `"kws": { "enabled": true }`。

#### 档位 D：自己微调训练新音色（Voice Studio + 外置 GPT-SoVITS）
- 训练需要外置官方 **GPT-SoVITS** 整合包（不需要放进本仓库，可用 `--gsv-dir` 或环境变量 `SIREN_GSV_DIR` 指定路径）。
- **显卡版本提醒（重要）**：
  - **RTX 20 / 30 / 40 系**：可使用 `cu118` 或 `cu128` 整合包；
  - **RTX 50 系（Blackwell, SM 12.x）**：**必须使用 `cu128`（PyTorch 2.7+ / CUDA 12.8+）** 整合包；
  - 如需将训练权重转为桌宠离线 ONNX 音色包，训练底模请选择 **V2 / V2ProPlus**（V3 / V4 暂不支持 Genie ONNX 转换）。

可随时运行自检脚本查看本机 GPU 推荐方案与依赖安装情况：
```powershell
powershell -ExecutionPolicy Bypass -File .\voice_studio\setup_gpu.ps1
```

---

## 3 步快速启动

### 第 1 步：准备配置与 Spine 模型
1. 复制 `config/config.example.json` 为 `config/config.json`，填入你的大模型 `api.apiKey`（默认适配 DeepSeek，也可改为任意 OpenAI 兼容接口）。
2. 如先用免模型在线语音，把 `config/config.json` 中的 `"tts.provider"` 改为 `"edge_tts"`。
3. 将合法获取的 Spine 4.1 模型（`model.png`、`model.skel`、`model.atlas` 及可选 `_icon.png`）放到 `assets/model/`（详见 [assets/model/README.md](assets/model/README.md)）。

### 第 2 步：指定虚拟环境 Python 并启动
如果 Python 依赖装在 Conda / venv 中，在启动 Electron 前设置 `SIREN_PYTHON`（或在已激活 Conda 的终端中直接运行）：
```powershell
# 示例：显式指定 Conda 环境里的 python.exe（推荐，避免主进程找不到依赖）
$env:SIREN_PYTHON = "D:\path\to\envs\sirenpet\python.exe"

cd app
npm start
```

### 第 3 步：右键菜单常用功能
启动后右键点击桌宠即可实时控制：
- **显示 / 隐藏聊天框**、**视角切换 → 全身 / 半身 / Q版**
- **切换音色**：自动扫描 `voices/` 全部音色包，点击即热切换（无需重启）
- **功能开关 → 语音引擎（热切换）**：在 `genie_onnx` / `gpt_sovits` / `edge_tts` / `openai_tts` 之间一键切换
- **语音设备（CPU / GPU）**、**情绪音色开关**、**声纹校验开关**

#### 自定义台词与语音

右键「快速设置 → 自定义台词与语音」可按戳脸、胸前、摸头、眩晕、固定对话分组，为每句台词选择开心、平静、低落或生气。固定对话还可沿用默认语气。实际效果取决于引擎和音色包提供的参考音频。

- 「试听」会播放所选版本，「补齐本组语音」按当前选择逐句检查，已有 WAV 直接复用。两者都会请求当前语音服务。使用在线引擎时，未命中缓存的合成可能产生费用。
- 可逐条改字、选择语气、启用、停用、添加和删除。删除后可立即撤销，取消关闭会放弃尚未保存的编辑。点击「恢复本组默认」只重置当前组。
- 摸头可选普通、长时间或两者。眩晕和固定对话按触发场景选择台词。同一场景有多句时随机抽取，尽量避免连续重复。若全都停用或删除，仍保留动作或事件流程。
- 「保存并立即生效」将编辑过的分组写入 `config/dialogues.json`，打包后位于 `SirenPetData/config/`。未编辑或恢复默认的分组使用原台词，并继承 `config.json` 的 `presetTones` 和原有唤醒、告别等配置。删除台词不会立即删除缓存文件。
- 语音服务就绪后，后台依次加载已启用的互动语音和固定对话。首次启动、切换音色和更换参考音频时会自动补齐缺少的 WAV。自由聊天不在预设列表中。
- 打包时随程序发布语音网关、音色包及配置模板。安装后首次运行由网关在程序旁的 `SirenPetData/tts_cache` 建立缓存，程序目录不可写时使用 Electron 用户数据目录下的 `SirenPetData`。

#### 摸头互动（全身 / 半身 / Q 版）

不按鼠标键，在发顶左右轻轻来回移动。轻抚时会飘出爱心，持续约 1.3 秒后出现动作和气泡，并尝试播报，约 6 秒后切换到长时间摸头台词。摸头语音成功开始后冷却 5 秒。若其他语音占用或仍在冷却，继续来回抚摸会重试，移开鼠标则取消待播台词。戳脸、胸前互动、走跑和普通动作期间也可摸头。按键拖动、中键旋转、聊天播报、Q 版登场、眩晕和倒地期间不会触发摸头。

右键「摸头互动」可调整灵敏度，分别开关爱心、气泡和语音。三个视角共用 `config/config.json` 的 `petting` 设置，默认开启。全身、半身使用 Spine 的 `hair_front` 和 `head` 骨骼定位，播放 `delight`。Q 版使用 `Bip001 HeadNub` 和 `Bip001 Head` 定位，播放 `talk_2`。

气泡与语音共用同一条台词。启用摸头及语音后，语音服务就绪时会按当前音色预热已启用的台词（内置五句，默认开心）。使用在线 TTS 时，缓存未命中会调用对应服务。关闭语音不影响动作和气泡。

#### Q 版毛衣赛莲

右键打开「Q版互动」，可以分别控制「自由活动」和「随机动作」。设置保存在 `config/config.json` 的 `qInteraction` 中。

切换到 Q 版时，角色会伴着泡泡和水波转一圈，落地后面向屏幕。可在「Q版互动 → 切换到 Q 版时旋转登场」中关闭（`spinOnEnter`，默认开启）。右键「Q版互动 → 转个圈」可在待机时单独播放，保留当前朝向。这个特效不改变桌宠窗口大小，也不计入眩晕。

- **自由活动**默认关闭。开启后沿当前高度左右走动，远距离偶尔小跑。可以只开散步或只开跑步。默认先转向移动方向，停下后再转回正面。活动范围可选当前屏幕工作区或原点左右 300 像素。原点取本次进入 Q 版后首次出发的位置，手动拖放会更新原点，也可以用菜单设置或返回原位。
- **随机动作**默认开启，可单独选择原地踏步、无声对话动作、左右张望、转圈和战斗动作。战斗默认关闭。只想看原地踏步时，关闭自由活动，在随机动作中只保留「面朝屏幕原地踏步」即可。
- 「自由活动」里的活跃程度控制两类行为之间的等待时间，安静为 45～120 秒，正常为 8～20 秒，活泼为 2～5 秒。默认鼠标停在角色上时暂停，移开后等待几秒再活动。打开聊天框、等待回复和语音对话时仍能做原地随机动作，暂停左右走跑。手动操作、互动语音、眩晕和右键菜单优先。

右键「功能开关」里开启「离线语音唤醒（KWS）」并取消「语音对话时自动弹出聊天框」，即可在聊天框隐藏时唤醒并语音对话。

右键「快速设置 → 视角缩放」可查看并独立输入全身、半身、Q 版的缩放百分比（50～300 的整数），保存后生效。滚轮开关关闭时仍可手动修改。右键勾选「允许滚轮缩放」（默认关闭），在角色上向上滚动放大、向下滚动缩小，每次 5%，范围 50%～300%。全身、半身和 Q 版分别记住倍率，关闭开关后仍保留大小。「恢复当前视角大小」只重置当前视角。聊天记录区可照常滚动。屏幕空间不足时会临时适配窗口，保存的倍率不变。

Q 版下右键「Q版互动 → 眩晕系统」可调整灵敏度、分别开关左键晃动和中键旋转反应，或选择「立即恢复」。默认开启。按住左键快速来回晃动或按住中键快速转约一圈，松手后触发眩晕。慢速移动、慢速旋转和单向拖动不计分。连续快速操作会加重眩晕，严重时倒地并保持末帧，随后自动回到 `talk_idle`。设置会保存，眩晕值只在本次运行中有效。

「播放眩晕语音」与图标、气泡分别控制。开启眩晕和语音后，启动或切换音色时会在后台加载五句台词，语音服务按当前引擎和音色合成，使用 `sad` 情绪（效果取决于引擎及音色包）。正式对话会打断眩晕语音。若使用在线 TTS，首次生成或缓存未命中时会调用对应服务。

互动台词默认值见 `app/src/voice-presets.js`。唤醒及告别台词来自 `config/config.json` 的 `kws`，内置固定台词见 `voice_server/tts_cache.py`。Electron 源码启动时，WAV 缓存位于项目根目录的 `tts_cache/`，打包版默认放在程序旁的 `SirenPetData/tts_cache/`。缓存中的固定对话放在 `dialogue/`，互动分为 `interaction/petting/`（摸头）、`interaction/dizziness/`（眩晕）、`interaction/face/`（戳脸）和 `interaction/chest/`（胸前）。旧版根目录和 `legacy/` 中的 WAV 会在命中时自动归类。普通自由聊天仍默认不写入缓存。文件名由台词、音色及合成参数等计算得出。保存后自动加载修改过的台词。

Q 版和 Spine 共用桌宠窗口、聊天面板与右键菜单。右键菜单第一项「显示/隐藏聊天框」可切换聊天。全身、半身和 Q 版都可以左键轻点脸颊或胸前触发不同动作，戳脸气泡前的爱心为粉色，胸前互动为青绿色。点击其他位置无反应。右键「点击互动」可分别开关戳脸、胸前服饰、文字气泡和互动语音，开启「显示互动区域（调试）」可查看已启用的脸颊（粉色）和胸前（青色）范围。戳脸与胸前各有三句内置语音，戳脸第一句平静、其余两句开心，胸前三句低落，文字与语音共用同一句台词。摸头仍用鼠标轻抚。左键拖动桌宠，按住鼠标中键（滚轮）左右拖动可旋转 Q 版模型。右键「播放动作」列出当前模型的动作。Q 版下关闭聊天后按 Esc 恢复正面待机。需要默认使用 Q 版时，可将 `config/config.json` 的 `ui.defaultView` 设为 `"q"`。

首次切到 Q 版时加载 `assets/model/siren02.sdp`，使用 WebGL 2。文件缺失或加载失败时保留当前视角。模型文件沿用项目的忽略规则，换电脑或构建前需把自己的 `QpetDemo/sdp/siren02.sdp` 复制到该位置。当前只支持毛衣版 c513_02，无需单独运行 QpetDemo。Three.js r180 的离线模块和 MIT 许可位于 `app/src/vendor/three/`。

---

## 常用环境变量速查

| 环境变量 | 说明 |
| --- | --- |
| `SIREN_PYTHON` | 指定 Electron 启动 `voice_server` / `kws_assistant` 时使用的 `python.exe` 路径 |
| `SIREN_GSV_DIR` | 指定本机外置 GPT-SoVITS 训练目录（供 `voice_studio/train_launcher.py` 自动识别） |
| `SIREN_KWS_MODELS_DIR` | 自定义 KWS / VAD / ASR / 声纹模型目录（默认 `models/kws_asr/`） |
| `GENIE_DATA_DIR` | 自定义 `GenieData/` 路径（默认读取仓库根目录 `GenieData/`） |

---

## 快速录制、训练与替换新音色

详见 [voice_studio/README.md](voice_studio/README.md)，标准 4 步流水线：

```powershell
# 1. 录制 4 情绪参考音频（或把长干声自动按静音切分成 32kHz 训练集 + .list）
python voice_studio/record_dataset.py --mode ref --out dataset/my_voice/ref_audio
python voice_studio/record_dataset.py --mode dataset --name my_voice --input-wav raw.wav

# 2. 检测显卡并拉起本地 GPT-SoVITS 训练 WebUI（支持 ONNX 请选 V2 / V2ProPlus）
python voice_studio/train_launcher.py --check
python voice_studio/train_launcher.py --webui --gsv-dir D:\path\to\GPT-SoVITS

# 3. 一键转 ONNX 并生成标准音色包到 voices/my_voice/（加 --zip 可同步导出分享包）
python voice_studio/pack_voice.py --id my_voice --name 我的音色 --source D:\train\my_voice --ref-dir dataset/my_voice/ref_audio --convert-onnx --force

# 4. 回到桌宠右键菜单「切换音色 -> 刷新音色列表」，点击即可热切换！
```

---

## 常见问题（FAQ）

- **启动后能聊天但没有声音？**
  1. 先检查 `http://127.0.0.1:9880/health` 是否正常返回；
  2. 如果用的是 Conda 环境，确认启动前已激活环境或设置了 `SIREN_PYTHON`；
  3. 如果还没放本地 ONNX 模型，右键切到 `Edge-TTS`（确保已安装 `edge-tts` 且有 `av` 或 `ffmpeg`）即可立即验证播放链路。
- **修改了 `config/config.json` 怎么没生效？**
  - **打包版（Release exe）** 首次运行会把默认配置复制到同级的 `SirenPetData/config/config.json`，之后请修改 `SirenPetData` 里的那份；**源码开发模式**直接读写仓库根目录的 `config/config.json`。
- **9880 端口被占用怎么办？**
  - 修改 `config/config.json` 中 `tts.url` 的端口（例如 `http://127.0.0.1:9882/tts`）后重启即可。

---

## Roadmap（后续计划）

### 已发布
- [x] **v1.0.0**：统一 Electron + Spine 4.1 架构、SSE 流式对话 + 按天长期记忆、4 情绪音色与表情联动（含右键可选情绪徽标）、4 种热切 TTS 语音网关、外置音色包热切换、离线 KWS/VAD/ASR 语音唤醒、声纹注册与独立 Voice Studio 音色工坊。
- [x] **v1.1.0（极速语音与唤醒配置化）**：
  - **TTS 响应大幅提速**：固定问候/告别语内容指纹磁盘缓存 + 后台空闲预热（唤醒/告别 ~5ms 级秒回）、4 情绪参考音频特征常驻内存（跨情绪零特征重算卡顿，带文件指纹自动失效）与长回复首句 14 字逗号快切；
  - **KWS 唤醒词与应答配置化**：支持在 `config.json` 中直接填写中文、英文（内置 12.6 万词 `en.phone` 词典）及中英混排唤醒词与自定义问候/告别语，启动自动校验生成 `SirenPetData/kws_keywords.txt` 并支持保存后 2 秒内热重载；
  - **无损配置升级**：老用户保留旧 `SirenPetData/config/config.json` 升级时自动无损补齐新版默认字段。
- [x] **v1.1.1（图形化快速设置 & 源码一键配置）**：
  - **图形化「快速设置」弹窗**：首次启动未填云端 API Key 自动弹出引导，平时可从右键菜单打开，支持主流模型一键预设、一键测试 API 连通、配置称呼与唤醒词，保存后免重启热生效；
  - **源码一键配置**：根目录新增 `setup.ps1` 与双击入口 `快速配置.bat`，支持国内镜像分档装依赖、自动解压轻量默认角色模型包 `SirenPet-starter-assets.zip` 并生成配置。
- [x] **v1.2.0（设置中心全面升级、极致省 CPU 与多模式语音）**：
  - **4 标签页图形化设置中心**：整合对话与人设（5 种语言风格含文言简短）、语音与设备（CPU/GPU 硬件自检与自动回退、扬声器/麦克风热切）、互动与外观（绿灰开关、3 档离线字体、6 档渲染帧率 `15/30/60/120/144/不受限`）及自定义台词；
  - **语音输入与 CPU 深度优化**：KWS 唤醒常驻 CPU 直降 98.7%（302% → 3.8% 单核），新增 **免唤醒自由对话（VAD）** 与 **按住热键说话（PTT · 纯 ASR · 0.6% 单核）**；
  - **视觉、流畅度与稳定性升级**：独立透明聊天窗（彻底消除开关闪烁）+ 鼠标穿透头顶回话气泡（情绪变色、匀速慢滚、听声平滑转身）；3060 Ti 等 30 系 GPU 流式防卡顿自适应缓冲；修复 Q 版高 DPI 下左右走跑高度漂移；内置右键「关于与鸣谢」入口。
- [x] **v1.2.1（人设背景升级、句首呼吸优化、待机姿态与离线转 ONNX 工具）**：
  - **赛莲默认人设全面升级**：扩充完善 `config.example.json` 背景故事、性格细节与互动准则（脱敏模板，保留称呼「王子殿下」）；
  - **Genie ONNX 句首呼吸与静音优化**：去除硬编码前置句号 `。`（可通过 `GENIE_LEADING_PERIOD=1` 恢复），并将起音裁剪升级为 20ms RMS 窗口 + 跳过孤立前导气声；
  - **设置中心与操作细节**：新增 Spine 定时待机姿态叠加小动作（含指定/随机动作池与间隔）；取消按 `Esc` 直接退出整个程序；修复 `settings:save` 中 `vad` 模式切换检测；
  - **新增 Voice Studio 图形化 ONNX 转换器**：提供轻量启动器版（`convert_gui.py`）与完全离线独立版源码（`convert_standalone_gui.py`，支持 V2 / V2ProPlus）。

### 近期迭代
- [ ] **v1.3.0（MCP 联网与工具生态）**：
  - Electron 主进程接入标准 **MCP（Model Context Protocol）Client**，支持联网搜索、天气、地图与实时资讯查询（保持角色自然口语播报）；
  - 读写型 MCP 工具权限确认弹窗、定时主动提醒与桌面陪伴触发。
- [ ] **v1.4.0（音色工坊图形化与更多扩展）**：
  - Voice Studio 图形化训练面板与自动 ASR 打标。

### 长期愿景（Vision / 真的能做，但看心情不保证不摆烂）
> 声明：以下方向作者**技术上全都能做**，唯一的不确定因素只有「犯懒摆烂周期」🫠——欢迎有兴趣的同好来 Issue 催更、交流脑洞，或者直接提 PR 一起肝！
- [ ] **物联网（IoT）与智能家居联动**：通过 Home Assistant / MQTT / MCP 桥接，用自然对话指挥赛莲关灯、开空调、拉窗帘（前提是作者没先在沙发上躺平）；
- [ ] **跨端协同（PC + 手机后台）**：推出轻量化手机端 / 移动端入口，把家里电脑或手机当成推理与记忆同步后台，出门也能把同一份记忆的赛莲揣兜里随时聊；
- [ ] **多终端与实体硬件陪伴**：探索接入**智能手表**及 **ESP32 等端侧语音硬件模组（实体毛绒娃娃 / 桌面智能摆件）**，终极目标：把二次元桌宠从屏幕里拽进现实世界！

---

## 致谢与开源安全说明

- **作者**：[全岛饭盒（抖音主页）](https://www.douyin.com/user/MS4wLjABAAAA4243tNuLLDr8sFQVHuHFRhs46NVwYyzLnkWGgwgbL9w)
- **特别鸣谢（思路启发与陪伴支持 · 抖音）**：
  - [doro芽儿🌱](https://v.douyin.com/zWbygadww7s/)
  - [UU酱](https://v.douyin.com/t2CfPyDEypA/)
  - [雪飘岩流](https://v.douyin.com/DohNiPOAM3w/)
- **技术参考与开源致谢**：
  - NIKKE 角色 Spine 模型展示与资源组织参考了开源项目 [CatToCat/live2d-game-artifact-gallery (nikke)](https://github.com/CatToCat/live2d-game-artifact-gallery/tree/main/nikke)，在此特别致谢。
  - 同时感谢 Electron、Spine、Three.js、GPT-SoVITS、Genie-TTS、sherpa-onnx（KWS / Silero VAD / SenseVoice / 3D-Speaker）等优秀开源生态项目。
- **隐私与仓库安全**：本仓库仅包含代码与脱敏配置模板，**不包含**真实 API Key、个人对话记忆、个人声纹、游戏解包 Spine 素材或语音模型权重（均已在 `.gitignore` 中排除）。
- **开源协议与版权声明**：项目代码基于 [MIT License](LICENSE) 开源；涉及的第三方模型与角色相关美术/语音素材版权均归原权利方所有，仅供个人学习与技术交流，严禁用于商业用途。
