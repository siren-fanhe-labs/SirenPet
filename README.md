# SirenPet

> 本人纯正赛莲厨 🫧！本项目基于《胜利女神：妮姬 / 新的希望》（**GODDESS OF VICTORY: NIKKE**）中的「小美人鱼」**赛莲（Siren）**制作，希望能把温柔又坚定的她带到桌面上陪你聊天；同时底层已完整解耦，换上你喜欢的 Spine 4.1 模型与自制音色包，也能轻松改造成任何你的本命角色！

轻量级 **Electron + Spine 4.1 AI 桌面宠物**，支持流式对话、按天长期日记记忆、情绪表情与音色联动（含右键可选情绪徽标）、**4 种可热切换 TTS 语音引擎**、**即插即用外置音色包**、可选离线语音唤醒（KWS / VAD / ASR / 声纹校验）以及独立的 **Voice Studio 音色工坊**。

> **不想自己配环境？** 直接前往本仓库右侧 **[Releases](../../releases)** 下载最新 Windows 开箱即用整合包（**`SirenPet-v1.1.1-win-x64.zip`**）：解压双击 `SirenPet.exe`，首次启动会自动弹出图形化**「快速设置」**窗口，填入自己的大模型 `apiKey`（或切到本地 Ollama）即可立刻开聊！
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
│   └── wardrobe/<id>/           # 可切换皮肤包（skin.json + skel/atlas/png）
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
- **显示 / 隐藏聊天框**、**全身 / 半身视角切换**
- **赛莲的衣柜**：在 `c513` 基础造型 / `c513_01` 深渊之花 / `c513_02` 毛衣（默认）/ `c513_03` 贝壳公主之间热切换，自动保存并记住上次选择
- **切换音色**：自动扫描 `voices/` 全部音色包，点击即热切换（无需重启）
- **功能开关 → 语音引擎（热切换）**：在 `genie_onnx` / `gpt_sovits` / `edge_tts` / `openai_tts` 之间一键切换
- **语音设备（CPU / GPU）**、**情绪音色开关**、**声纹校验开关**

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

### 近期迭代
- [ ] **v1.1.2（赛莲的衣柜）**：
  - 右键菜单新增「赛莲的衣柜」，支持 4 套造型热切换并自动记住上次退出时的外观。
- [ ] **v1.2.0（MCP 联网与工具生态）**：
  - Electron 主进程接入标准 **MCP（Model Context Protocol）Client**，支持联网搜索、天气、地图与实时资讯查询（保持角色自然口语播报）；
  - 读写型 MCP 工具权限确认弹窗、定时主动提醒与桌面陪伴触发。
- [ ] **v1.3.0（音色工坊与极致低延迟）**：
  - Voice Studio 图形化训练面板与自动 ASR 打标；
  - 可选高性能流式 TTS 后端（如 NVIDIA CUDA 加速插件 / 新一代原生低延迟流式语音模型）。

### 长期愿景（Vision / 真的能做，但看心情不保证不摆烂）
> 声明：以下方向作者**技术上全都能做**，唯一的不确定因素只有「犯懒摆烂周期」🫠——欢迎有兴趣的同好来 Issue 催更、交流脑洞，或者直接提 PR 一起肝！
- [ ] **物联网（IoT）与智能家居联动**：通过 Home Assistant / MQTT / MCP 桥接，用自然对话指挥赛莲关灯、开空调、拉窗帘（前提是作者没先在沙发上躺平）；
- [ ] **跨端协同（PC + 手机后台）**：推出轻量化手机端 / 移动端入口，把家里电脑或手机当成推理与记忆同步后台，出门也能把同一份记忆的赛莲揣兜里随时聊；
- [ ] **多终端与实体硬件陪伴**：探索接入**智能手表**及 **ESP32 等端侧语音硬件模组（实体毛绒娃娃 / 桌面智能摆件）**，终极目标：把二次元桌宠从屏幕里拽进现实世界！

---

## 致谢与开源安全说明

- **参考与致谢**：
  - NIKKE 角色 Spine 模型展示与资源组织参考了开源项目 [CatToCat/live2d-game-artifact-gallery (nikke)](https://github.com/CatToCat/live2d-game-artifact-gallery/tree/main/nikke)，在此特别致谢。
  - 同时感谢 Electron、Spine、GPT-SoVITS、Genie-TTS、sherpa-onnx（KWS / Silero VAD / SenseVoice / 3D-Speaker）等优秀开源生态项目。
- **隐私与仓库安全**：本仓库仅包含代码与脱敏配置模板，**不包含**真实 API Key、个人对话记忆、个人声纹、游戏解包 Spine 素材或语音模型权重（均已在 `.gitignore` 中排除）。
- **开源协议与版权声明**：项目代码基于 [MIT License](LICENSE) 开源；涉及的第三方模型与角色相关美术/语音素材版权均归原权利方所有，仅供个人学习与技术交流，严禁用于商业用途。
