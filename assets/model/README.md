# Spine 4.1 角色模型放置说明

请将合法获取的 Spine 4.1 模型文件放入本目录（本目录的模型二进制文件默认由 `.gitignore` 忽略，不提交到 GitHub）：

- `model.skel`：Spine 4.1 二进制骨骼文件
- `model.atlas`：图集描述文件
- `model.png`：图集贴图
- `_icon.png`：聊天面板与启动页头像（可选）

如果文件名不同，可在 `config/config.json` 的 `model` 字段中修改对应路径。

## 赛莲的衣柜（多皮肤）

可切换皮肤放在 `assets/model/wardrobe/<id>/` 目录，每个皮肤目录包含：

- `skin.json`：皮肤元数据（`id` / `name` / `skel` / `atlas` / `icon`）
- `.skel` / `.atlas` / `.png`：该造型的 Spine 4.1 模型与所有图集贴图页（如 `c513_01` 有两张 png）
- `_icon.png`：聊天头像（可选）

当前默认内置 4 套：`c513` 基础造型、`c513_01` 深渊之花、`c513_02` 毛衣（默认）、`c513_03` 贝壳公主。切换后会自动写入 `config/config.json` 的 `model.skin`，下次启动沿用。
