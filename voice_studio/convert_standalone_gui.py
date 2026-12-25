#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""完全独立版 GPT-SoVITS (V2 / V2ProPlus) -> Genie ONNX 图形化转换器。

特点：
- 不需要安装 Python / Conda，不需要 GenieData，不需要联网
- 内置 4.2MB V2 / V2ProPlus ONNX 模板与 Key 清单
- 仅依赖 torch (CPU) + onnx + numpy + tkinter，可直接打成 --onedir 绿色包发给别人
- 原 .ckpt / .pth 不会被修改；先转到临时目录，校验全部产物齐全后再落盘
"""

from __future__ import annotations

import gc
import json
import os
import queue
import shutil
import sys
import tempfile
import threading
import time
import tkinter as tk
import types
from collections import OrderedDict
from io import BytesIO
from pathlib import Path
from tkinter import filedialog, messagebox, scrolledtext, ttk

APP_TITLE = "GPT-SoVITS 转 Genie ONNX（完全独立版）"

REQUIRED_V2 = [
    "t2s_encoder_fp32.onnx",
    "t2s_encoder_fp32.bin",
    "t2s_first_stage_decoder_fp32.onnx",
    "t2s_shared_fp16.bin",
    "t2s_stage_decoder_fp32.onnx",
    "vits_fp32.onnx",
    "vits_fp16.bin",
]
REQUIRED_V2PP = REQUIRED_V2 + [
    "prompt_encoder_fp32.onnx",
    "prompt_encoder_fp16.bin",
]


class HParams:
    """兼容 GPT-SoVITS .pth pickle 中的 utils.HParams。"""

    def __init__(self, **kwargs):
        for k, v in kwargs.items():
            if type(v) is dict:
                v = HParams(**v)
            self[k] = v

    def keys(self):
        return self.__dict__.keys()

    def items(self):
        return self.__dict__.items()

    def values(self):
        return self.__dict__.values()

    def __len__(self):
        return len(self.__dict__)

    def __getitem__(self, key):
        return getattr(self, key)

    def __setitem__(self, key, value):
        return setattr(self, key, value)

    def __contains__(self, key):
        return key in self.__dict__

    def __repr__(self):
        return self.__dict__.__repr__()


def _ensure_utils_module() -> None:
    if "utils" not in sys.modules:
        mod = types.ModuleType("utils")
        mod.HParams = HParams
        sys.modules["utils"] = mod


def resource_data_dir() -> Path:
    """定位打包内置的 Data/ 目录（支持 PyInstaller frozen 和源码运行）。"""
    if getattr(sys, "frozen", False):
        base = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
        cand = base / "genie_data_templates"
        if cand.is_dir():
            return cand
        cand2 = Path(sys.executable).resolve().parent / "_internal" / "genie_data_templates"
        if cand2.is_dir():
            return cand2
    # 源码模式回退：尝试从已安装的 genie_tts 包读取 Data/
    here = Path(__file__).resolve().parent
    local_tpl = here / "genie_data_templates"
    if local_tpl.is_dir():
        return local_tpl
    import importlib.util

    spec = importlib.util.find_spec("genie_tts")
    if spec and spec.submodule_search_locations:
        pkg_data = Path(list(spec.submodule_search_locations)[0]) / "Data"
        if pkg_data.is_dir():
            return pkg_data
    raise FileNotFoundError("找不到内置模板目录 genie_data_templates/（包含 v2 / v2ProPlus 模板）")


def human_size(num: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024:
            return f"{num:.1f}{unit}"
        num /= 1024
    return f"{num:.1f}TB"


def load_sovits_model(pth_path: str):
    import torch

    _ensure_utils_module()
    with open(pth_path, "rb") as f:
        meta = f.read(2)
        if meta != b"PK":
            data = b"PK" + f.read()
            bio = BytesIO(data)
            bio.seek(0)
            return torch.load(bio, map_location="cpu", weights_only=False)
    return torch.load(pth_path, map_location="cpu", weights_only=False)


def load_gpt_model(ckpt_path: str):
    import torch

    return torch.load(ckpt_path, map_location="cpu", weights_only=True)


def extract_sovits_version(state) -> str | None:
    config = state.get("config") if isinstance(state, dict) else None
    version = None
    if config is not None:
        version = getattr(config, "version", None)
        if not version and hasattr(config, "get"):
            version = config.get("version")
        if not version:
            mc = getattr(config, "model", None)
            if mc is None and hasattr(config, "get"):
                mc = config.get("model")
            if isinstance(mc, dict):
                version = mc.get("version")
    return str(version).lower() if version else None


def _relink_onnx_external(old_onnx: Path, new_onnx: Path, index_table: dict, bin_filename: str) -> None:
    import onnx

    model = onnx.load_model(str(old_onnx), load_external_data=False)
    for tensor in model.graph.initializer:
        if tensor.name in index_table:
            tensor.ClearField("raw_data")
            tensor.data_location = onnx.TensorProto.EXTERNAL
            info = index_table[tensor.name]
            del tensor.external_data[:]
            for k, v in (
                ("location", bin_filename),
                ("offset", str(info["offset"])),
                ("length", str(info["length"])),
            ):
                entry = tensor.external_data.add()
                entry.key = k
                entry.value = v
    onnx.save(model, str(new_onnx))


def _write_fp16_bin_and_index(
    state_dict: dict,
    key_list_path: Path,
    fp16_bin_path: Path,
    key_mapper,
) -> dict:
    import torch

    with open(key_list_path, "r", encoding="utf-8") as f:
        onnx_keys = [line.strip() for line in f if line.strip()]

    index_table = OrderedDict()
    current_fp32_offset = 0
    with open(fp16_bin_path, "wb") as f_bin:
        for onnx_key in onnx_keys:
            src_key = key_mapper(onnx_key)
            tensor = state_dict.get(src_key)
            if tensor is None:
                raise ValueError(f"在权重中找不到键: {src_key} (ONNX: {onnx_key})")
            arr_fp16 = tensor.to(torch.float16).cpu().numpy()
            raw = arr_fp16.tobytes()
            f_bin.write(raw)
            fp32_len = len(raw) * 2
            index_table[onnx_key] = {"offset": current_fp32_offset, "length": fp32_len}
            current_fp32_offset += fp32_len
    return index_table


def _build_t2s_encoder(ckpt_sd: dict, pth_sd: dict, tpl_onnx: Path, out_dir: Path) -> None:
    import onnx
    import torch

    onnx_keys = [
        "encoder.ar_text_embedding.word_embeddings.weight",
        "encoder.bert_proj.weight",
        "encoder.bert_proj.bias",
        "encoder.ar_text_position.alpha",
        "vits.ssl_proj.weight",
        "vits.ssl_proj.bias",
        "vits.quantizer.vq.layers.0._codebook.embed",
    ]
    out_bin = out_dir / "t2s_encoder_fp32.bin"
    out_onnx = out_dir / "t2s_encoder_fp32.onnx"
    model = onnx.load(str(tpl_onnx), load_external_data=False)
    init_map = {init.name: init for init in model.graph.initializer}
    current_offset = 0
    with open(out_bin, "wb") as f_bin:
        for onnx_key in onnx_keys:
            if onnx_key.startswith("encoder."):
                src_key = "model." + onnx_key[len("encoder."):]
                src_sd = ckpt_sd
            else:
                src_key = onnx_key[len("vits."):]
                src_sd = pth_sd
            tensor = src_sd.get(src_key)
            if tensor is None:
                raise ValueError(f"在权重中找不到键: {src_key} (ONNX: {onnx_key})")
            raw = tensor.to(torch.float32).cpu().numpy().tobytes()
            length = len(raw)
            f_bin.write(raw)
            if onnx_key in init_map:
                tp = init_map[onnx_key]
                tp.ClearField("raw_data")
                tp.data_location = onnx.TensorProto.EXTERNAL
                del tp.external_data[:]
                for k, v in (
                    ("location", out_bin.name),
                    ("offset", str(current_offset)),
                    ("length", str(length)),
                ):
                    entry = tp.external_data.add()
                    entry.key = k
                    entry.value = v
            current_offset += length
    onnx.save(model, str(out_onnx))


def commit_output_dir(tmp_dir: Path, output_dir: Path, force: bool, log_fn) -> None:
    if output_dir.exists():
        if output_dir.is_dir() and any(output_dir.iterdir()):
            if not force:
                raise RuntimeError(f"输出目录非空: {output_dir}")
            backup = output_dir.with_name(f"{output_dir.name}.bak-{time.strftime('%Y%m%d-%H%M%S')}")
            output_dir.rename(backup)
            log_fn(f"[备份] 旧目录已备份至: {backup}\n")
        elif output_dir.is_dir():
            output_dir.rmdir()
        else:
            output_dir.unlink()
    tmp_dir.rename(output_dir)


def run_conversion(
    ckpt_path: Path,
    pth_path: Path,
    output_dir: Path,
    check_only: bool,
    force: bool,
    log_fn,
) -> tuple[bool, str]:
    tpl_root = resource_data_dir()
    log_fn(f"[模板] {tpl_root}\n")
    log_fn(f"[输入] ckpt: {ckpt_path.name} ({human_size(ckpt_path.stat().st_size)})\n")
    log_fn(f"[输入] pth : {pth_path.name} ({human_size(pth_path.stat().st_size)})\n")

    with pth_path.open("rb") as fh:
        if fh.read(2) != b"PK":
            log_fn("[信息] 检测到 GPT-SoVITS 自定义 2 字节前缀，将自动跳过（不改原文件）。\n")

    log_fn("[加载] 正在读取 SoVITS (.pth)...\n")
    pth_data = load_sovits_model(str(pth_path))
    ver = extract_sovits_version(pth_data)
    is_v2pp = (pth_path.stat().st_size > 150 * 1024 * 1024) if not ver else (ver == "v2proplus")
    detected_label = ver or ("v2proplus" if is_v2pp else "v2")
    log_fn(f"[检测] 模型架构: {detected_label}\n")

    if ver and ver not in ("v2", "v2proplus"):
        del pth_data
        gc.collect()
        return False, f"不支持的架构：{ver}（仅支持 V2 / V2ProPlus）"

    if check_only:
        del pth_data
        gc.collect()
        return True, f"检查通过，可用于转换为 Genie ONNX（{detected_label}）。"

    if not isinstance(pth_data, dict) or "weight" not in pth_data:
        return False, "SoVITS .pth 文件缺少 weight 字段。"
    pth_sd = pth_data["weight"]

    log_fn("[加载] 正在读取 GPT (.ckpt)...\n")
    ckpt_data = load_gpt_model(str(ckpt_path))
    if not isinstance(ckpt_data, dict) or "weight" not in ckpt_data:
        return False, "GPT .ckpt 文件缺少 weight 字段。"
    ckpt_sd = ckpt_data["weight"]

    output_dir.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"{output_dir.name}_tmp_", dir=str(output_dir.parent)))

    try:
        # 1. T2S decoder (v2 和 v2ProPlus 共用)
        log_fn("[1/4] 正在转换 T2S Decoder...\n")
        t2s_index = _write_fp16_bin_and_index(
            ckpt_sd,
            tpl_root / "v2" / "Keys" / "t2s_onnx_keys.txt",
            tmp_dir / "t2s_shared_fp16.bin",
            lambda k: f"model.{k.replace('transformer_encoder', 'h')}",
        )
        _relink_onnx_external(
            tpl_root / "v2" / "Models" / "t2s_stage_decoder_fp32.onnx",
            tmp_dir / "t2s_stage_decoder_fp32.onnx",
            t2s_index,
            "t2s_shared_fp32.bin",
        )
        _relink_onnx_external(
            tpl_root / "v2" / "Models" / "t2s_first_stage_decoder_fp32.onnx",
            tmp_dir / "t2s_first_stage_decoder_fp32.onnx",
            t2s_index,
            "t2s_shared_fp32.bin",
        )

        # 2. VITS
        log_fn("[2/4] 正在转换 VITS 声码器...\n")
        if is_v2pp:
            vits_keys = tpl_root / "v2ProPlus" / "Keys" / "vits_weights.txt"
            vits_tpl = tpl_root / "v2ProPlus" / "Models" / "vits_fp32.onnx"
        else:
            vits_keys = tpl_root / "v2" / "Keys" / "vits_onnx_keys.txt"
            vits_tpl = tpl_root / "v2" / "Models" / "vits_fp32.onnx"
        vits_index = _write_fp16_bin_and_index(
            pth_sd,
            vits_keys,
            tmp_dir / "vits_fp16.bin",
            lambda k: k[len("vq_model."):] if k.startswith("vq_model.") else k,
        )
        _relink_onnx_external(vits_tpl, tmp_dir / "vits_fp32.onnx", vits_index, "vits_fp32.bin")

        # 3. T2S encoder
        log_fn("[3/4] 正在转换 T2S Encoder...\n")
        _build_t2s_encoder(
            ckpt_sd,
            pth_sd,
            tpl_root / "v2" / "Models" / "t2s_encoder_fp32.onnx",
            tmp_dir,
        )

        # 4. Prompt encoder (仅 V2ProPlus)
        if is_v2pp:
            log_fn("[4/4] 正在转换 Prompt Encoder（V2ProPlus）...\n")
            pe_index = _write_fp16_bin_and_index(
                pth_sd,
                tpl_root / "v2ProPlus" / "Keys" / "prompt_encoder_weights.txt",
                tmp_dir / "prompt_encoder_fp16.bin",
                lambda k: k[len("vq_model."):] if k.startswith("vq_model.") else k,
            )
            _relink_onnx_external(
                tpl_root / "v2ProPlus" / "Models" / "prompt_encoder_fp32.onnx",
                tmp_dir / "prompt_encoder_fp32.onnx",
                pe_index,
                "prompt_encoder_fp32.bin",
            )
        else:
            log_fn("[4/4] V2 架构无需 Prompt Encoder，已跳过。\n")

        required = REQUIRED_V2PP if is_v2pp else REQUIRED_V2
        missing = [n for n in required if not (tmp_dir / n).is_file()]
        if missing:
            raise RuntimeError(f"产物不完整，缺少: {', '.join(missing)}")

        commit_output_dir(tmp_dir, output_dir, force, log_fn)

        total = 0
        log_fn(f"\n[产物] 已生成 {len(required)} 个文件：\n")
        for f in sorted(output_dir.rglob("*")):
            if f.is_file():
                sz = f.stat().st_size
                total += sz
                log_fn(f"  {human_size(sz):>9}  {f.relative_to(output_dir)}\n")
        log_fn(f"\n[成功] 总计 {human_size(total)} -> {output_dir}\n")
        return True, f"转换成功（{detected_label}，共 {len(required)} 个文件，{human_size(total)}）！"
    except Exception as exc:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        return False, str(exc)
    finally:
        del ckpt_data, pth_data
        gc.collect()


def find_unique_sibling(folder: Path, pattern: str) -> str:
    if not folder.is_dir():
        return ""
    hits = sorted(folder.glob(pattern))
    return str(hits[0].resolve()) if len(hits) == 1 else ""


class StandaloneConverterApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.root.title(APP_TITLE)
        self.root.geometry("680x480")
        self.root.minsize(620, 420)

        self.ckpt_var = tk.StringVar()
        self.pth_var = tk.StringVar()
        self.out_var = tk.StringVar()
        self.status_var = tk.StringVar(value="开箱即用 · 无需 Python / GenieData")

        self.log_queue: queue.Queue[str] = queue.Queue()
        self.running = False

        self._build_ui()
        self._poll_logs()

    def _build_ui(self) -> None:
        outer = ttk.Frame(self.root, padding=14)
        outer.pack(fill=tk.BOTH, expand=True)

        ttk.Label(outer, text="GPT-SoVITS → Genie ONNX 转换器（独立版）", font=("Microsoft YaHei UI", 13, "bold")).pack(anchor=tk.W, pady=(0, 2))
        ttk.Label(
            outer,
            text="无需安装 Python / Conda / GenieData。选好 .ckpt 和 .pth 点击「开始转换」即可（仅支持 V2 / V2ProPlus）。",
            foreground="#555555",
        ).pack(anchor=tk.W, pady=(0, 10))

        form = ttk.LabelFrame(outer, text="选择模型文件", padding=10)
        form.pack(fill=tk.X, pady=(0, 10))
        form.columnconfigure(1, weight=1)

        self._add_row(form, 0, "GPT (.ckpt)：", self.ckpt_var, self._pick_ckpt)
        self._add_row(form, 1, "SoVITS (.pth)：", self.pth_var, self._pick_pth)
        self._add_row(form, 2, "输出文件夹：", self.out_var, self._pick_out_dir)

        btn_row = ttk.Frame(outer)
        btn_row.pack(fill=tk.X, pady=(0, 10))

        self.check_btn = ttk.Button(btn_row, text="检查版本", command=lambda: self._start_task(True))
        self.check_btn.pack(side=tk.LEFT, padx=(0, 8))

        self.convert_btn = ttk.Button(btn_row, text="开始转换 ONNX", command=lambda: self._start_task(False))
        self.convert_btn.pack(side=tk.LEFT, padx=(0, 8))

        self.open_btn = ttk.Button(btn_row, text="打开输出目录", command=self._open_out_dir)
        self.open_btn.pack(side=tk.LEFT)

        ttk.Label(btn_row, textvariable=self.status_var, foreground="#2b579a").pack(side=tk.RIGHT)

        log_box = ttk.LabelFrame(outer, text="转换日志", padding=6)
        log_box.pack(fill=tk.BOTH, expand=True)

        self.log_text = scrolledtext.ScrolledText(
            log_box,
            wrap=tk.WORD,
            font=("Consolas", 9),
            state=tk.DISABLED,
            height=10,
        )
        self.log_text.pack(fill=tk.BOTH, expand=True)

    def _add_row(self, parent: ttk.Frame, row: int, label: str, var: tk.StringVar, cmd) -> None:
        ttk.Label(parent, text=label, width=14, anchor=tk.E).grid(row=row, column=0, sticky=tk.E, padx=(0, 6), pady=5)
        ttk.Entry(parent, textvariable=var).grid(row=row, column=1, sticky=tk.EW, padx=(0, 6), pady=5)
        ttk.Button(parent, text="选择...", width=8, command=cmd).grid(row=row, column=2, pady=5)

    def _auto_fill(self, picked: Path, kind: str) -> None:
        folder = picked.parent
        if kind == "ckpt" and not self.pth_var.get().strip():
            hit = find_unique_sibling(folder, "*.pth")
            if hit:
                self.pth_var.set(hit)
        elif kind == "pth" and not self.ckpt_var.get().strip():
            hit = find_unique_sibling(folder, "*.ckpt")
            if hit:
                self.ckpt_var.set(hit)
        if not self.out_var.get().strip():
            self.out_var.set(str((folder / "onnx").resolve()))

    def _pick_ckpt(self) -> None:
        p = filedialog.askopenfilename(title="选择 GPT 权重 (.ckpt)", filetypes=[("GPT 权重", "*.ckpt"), ("所有文件", "*.*")])
        if p:
            rp = Path(p).resolve()
            self.ckpt_var.set(str(rp))
            self._auto_fill(rp, "ckpt")

    def _pick_pth(self) -> None:
        p = filedialog.askopenfilename(title="选择 SoVITS 权重 (.pth)", filetypes=[("SoVITS 权重", "*.pth"), ("所有文件", "*.*")])
        if p:
            rp = Path(p).resolve()
            self.pth_var.set(str(rp))
            self._auto_fill(rp, "pth")

    def _pick_out_dir(self) -> None:
        p = filedialog.askdirectory(title="选择 ONNX 输出文件夹")
        if p:
            self.out_var.set(str(Path(p).resolve()))

    def _open_out_dir(self) -> None:
        out = self.out_var.get().strip()
        if not out:
            messagebox.showinfo(APP_TITLE, "还没有设置输出目录。")
            return
        p = Path(out)
        if not p.exists():
            p = p.parent
        if p.exists():
            os.startfile(str(p))
        else:
            messagebox.showwarning(APP_TITLE, f"目录不存在：\n{out}")

    def _append_log(self, text: str) -> None:
        self.log_text.configure(state=tk.NORMAL)
        self.log_text.insert(tk.END, text)
        self.log_text.see(tk.END)
        self.log_text.configure(state=tk.DISABLED)

    def _set_running(self, flag: bool, status: str) -> None:
        self.running = flag
        self.status_var.set(status)
        st = tk.DISABLED if flag else tk.NORMAL
        self.check_btn.configure(state=st)
        self.convert_btn.configure(state=st)

    def _start_task(self, check_only: bool) -> None:
        if self.running:
            return
        ckpt = self.ckpt_var.get().strip()
        pth = self.pth_var.get().strip()
        out_dir = self.out_var.get().strip()
        if not ckpt or not Path(ckpt).is_file():
            messagebox.showwarning(APP_TITLE, "请先选择有效的 .ckpt 文件。")
            return
        if not pth or not Path(pth).is_file():
            messagebox.showwarning(APP_TITLE, "请先选择有效的 .pth 文件。")
            return
        if not out_dir:
            out_dir = str((Path(pth).parent / "onnx").resolve())
            self.out_var.set(out_dir)

        force = False
        out_path = Path(out_dir)
        if not check_only and out_path.exists() and out_path.is_dir() and any(out_path.iterdir()):
            if not messagebox.askyesno(APP_TITLE, f"输出目录非空：\n{out_dir}\n\n是否自动备份旧目录后继续转换？"):
                return
            force = True

        self.log_text.configure(state=tk.NORMAL)
        self.log_text.delete("1.0", tk.END)
        self.log_text.configure(state=tk.DISABLED)

        self._set_running(True, "正在检查..." if check_only else "正在转换...")

        def _worker():
            ok, msg = False, ""
            try:
                ok, msg = run_conversion(
                    Path(ckpt).resolve(),
                    Path(pth).resolve(),
                    Path(out_dir).resolve(),
                    check_only,
                    force,
                    lambda s: self.log_queue.put(s),
                )
            except Exception as exc:
                msg = str(exc)
                self.log_queue.put(f"[错误] {exc}\n")
            self.root.after(0, lambda: self._on_done(ok, msg, check_only, out_dir))

        threading.Thread(target=_worker, daemon=True).start()

    def _on_done(self, ok: bool, msg: str, check_only: bool, out_dir: str) -> None:
        if ok:
            self._set_running(False, "检查通过" if check_only else "转换完成！")
            if check_only:
                messagebox.showinfo(APP_TITLE, msg)
            else:
                if messagebox.askyesno(APP_TITLE, f"{msg}\n\n输出目录：\n{out_dir}\n\n是否现在打开输出文件夹？"):
                    self._open_out_dir()
        else:
            self._set_running(False, "转换失败")
            messagebox.showerror(APP_TITLE, f"失败：{msg}")

    def _poll_logs(self) -> None:
        while True:
            try:
                line = self.log_queue.get_nowait()
            except queue.Empty:
                break
            self._append_log(line)
        self.root.after(80, self._poll_logs)


def main() -> None:
    if len(sys.argv) >= 2 and sys.argv[1] == "--cli-test":
        # 供打包后自动化烟雾测试（无 GUI）
        import argparse

        ap = argparse.ArgumentParser()
        ap.add_argument("--cli-test", action="store_true")
        ap.add_argument("--ckpt", required=True)
        ap.add_argument("--pth", required=True)
        ap.add_argument("--output-dir", required=True)
        ap.add_argument("--check-only", action="store_true")
        ap.add_argument("--force", action="store_true")
        args = ap.parse_args()
        ok, msg = run_conversion(
            Path(args.ckpt).resolve(),
            Path(args.pth).resolve(),
            Path(args.output_dir).resolve(),
            args.check_only,
            args.force,
            lambda s: sys.stdout.write(s),
        )
        print(msg, flush=True)
        sys.exit(0 if ok else 1)

    root = tk.Tk()
    try:
        ttk.Style().theme_use("vista")
    except Exception:
        pass
    StandaloneConverterApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
