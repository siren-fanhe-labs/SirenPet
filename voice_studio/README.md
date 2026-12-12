# Voice Studio —— 独立音色工坊

本目录完全独立于桌宠运行期，用于**快速录音频 → 切分训练集 → 启动 GPT-SoVITS 训练 → 一键导出可热切换的标准音色包**。

## 1. 录制 4 情绪参考音频（`ref_audio/`）

```powershell
python voice_studio/record_dataset.py --mode ref --out dataset/my_voice/ref_audio
```

按终端提示依次朗读 `neutral`、`happy`、`sad`、`angry` 四句台词，自动裁掉首尾静音并保存 32kHz 单声道 WAV，同时生成 `ref_manifest.json` 记录对应台词。

## 2. 录制或切分训练集干声（`.wav` + `.list`）

从已有长音频切分（无需麦克风）：
```powershell
python voice_studio/record_dataset.py --mode dataset --name my_voice --input-wav path/to/raw.wav
```

或直接用麦克风录制 60 秒后自动按静音切分：
```powershell
python voice_studio/record_dataset.py --mode dataset --name my_voice --seconds 60
```

产出位于 `dataset/my_voice/wavs/` 和 `dataset/my_voice/my_voice.list`（标准 GPT-SoVITS `path|speaker|lang|text` 格式）。

## 3. 启动 GPT-SoVITS 训练

```powershell
# 检测显卡（RTX 50 系 Blackwell 自动推荐 cu128，20/30/40 系推荐 cu118）
python voice_studio/train_launcher.py --check

# 一键启动匹配的 GPT-SoVITS WebUI
python voice_studio/train_launcher.py --webui
# 若未自动发现目录，可手动指定：
python voice_studio/train_launcher.py --webui --gsv-dir D:\path\to\GPT-SoVITS
```

> **版本提醒**：如需转为轻量化 ONNX 音色包给桌宠离线运行，训练底模请选择 **V2 / V2ProPlus**（V3 / V4 暂不支持 Genie ONNX 转换）。

## 4. 一键打包标准音色包（`voices/<id>/`）

把训练好的 `.ckpt` + `.pth` 自动转 ONNX 并落到 `voices/<id>/`：
```powershell
python voice_studio/pack_voice.py `
  --id my_voice `
  --name 我的音色 `
  --source D:\train\my_voice `
  --ref-dir dataset/my_voice/ref_audio `
  --convert-onnx `
  --force
```

如果已有现成 ONNX 9 件套（例如从旧工程迁入），直接打包无需重复转换：
```powershell
python voice_studio/pack_voice.py `
  --id siren `
  --name 赛莲 `
  --onnx-dir path/to/onnx_models `
  --ref-dir path/to/ref_audio `
  --prompt-text "感觉只要穿上这条裙子，就能等来王子殿下。" `
  --force
```

加 `--zip` 可同步产出 `<id>.voicepack.zip` 便于分享或上传 GitHub Releases；加 `--include-native` 可同时把 `.ckpt`/`.pth` 放进 `native/` 供原生 GPT-SoVITS 热切权重。

## 5. 声纹注册（可选，用于语音唤醒只认主人）

```powershell
python voice_studio/enroll_voice.py
```
按核心语句朗读 3~5 段后自动进行余弦相似度自检并保存 `my_voice.npy`，运行中的语音助手会自动热重载。
