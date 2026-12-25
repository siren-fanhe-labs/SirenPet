#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""极简图形界面：选择 GPT (.ckpt) 与 SoVITS (.pth) 一键转为 Genie-TTS ONNX 9 件套。

纯 Python 标准库实现，打包成单文件 exe 仅约 10 MB，运行时调用本机已安装的
genie_convert Python 环境（自带 torch + genie-tts），不污染推理环境。
"""

from __future__ import annotations

import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, scrolledtext, ttk

APP_TITLE = "GPT-SoVITS 转 Genie ONNX 工具"

# 内置在 exe 里的独立转换工作脚本（由 genie_convert Python 执行）
WORKER_SCRIPT = r"""
import argparse
import gc
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    if _s is not None and hasattr(_s, "reconfigure"):
        try:
            _s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

REQUIRED_OUTPUTS = [
    "t2s_encoder_fp32.onnx",
    "t2s_encoder_fp32.bin",
    "t2s_first_stage_decoder_fp32.onnx",
    "t2s_shared_fp16.bin",
    "t2s_stage_decoder_fp32.onnx",
    "vits_fp32.onnx",
    "vits_fp16.bin",
    "prompt_encoder_fp32.onnx",
    "prompt_encoder_fp16.bin",
]

def human_size(num):
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024:
            return f"{num:.1f}{unit}"
        num /= 1024
    return f"{num:.1f}TB"

def read_sovits_version(pth_path):
    try:
        from genie_tts.Converter.load_state_dict import load_sovits_model
        state = load_sovits_model(str(pth_path))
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
        del state
        gc.collect()
        return str(version).lower() if version else None
    except Exception as exc:
        print(f"[警告] 读取 pth 版本失败（可忽略）: {exc}", flush=True)
        return None

def commit_output_dir(tmp_dir, output_dir, force):
    if output_dir.exists():
        if output_dir.is_dir() and any(output_dir.iterdir()):
            if not force:
                raise RuntimeError(f"输出目录非空: {output_dir}")
            backup = output_dir.with_name(f"{output_dir.name}.bak-{time.strftime('%Y%m%d-%H%M%S')}")
            output_dir.rename(backup)
            print(f"[备份] 旧模型已备份到: {backup}", flush=True)
        elif output_dir.is_dir():
            output_dir.rmdir()
        else:
            output_dir.unlink()
    tmp_dir.rename(output_dir)

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--ckpt", required=True)
    p.add_argument("--pth", required=True)
    p.add_argument("--output-dir", required=True)
    p.add_argument("--genie-data", required=True)
    p.add_argument("--check-only", action="store_true")
    p.add_argument("--force", action="store_true")
    args = p.parse_args()

    ckpt = Path(args.ckpt).resolve()
    pth = Path(args.pth).resolve()
    output_dir = Path(args.output_dir).resolve()
    data_dir = Path(args.genie_data).resolve()

    if not ckpt.is_file():
        print(f"[错误] 找不到 ckpt 文件: {ckpt}", flush=True)
        sys.exit(1)
    if not pth.is_file():
        print(f"[错误] 找不到 pth 文件: {pth}", flush=True)
        sys.exit(1)
    if not data_dir.is_dir():
        print(f"[错误] 找不到 GenieData 目录: {data_dir}", flush=True)
        sys.exit(1)

    os.environ["GENIE_DATA_DIR"] = str(data_dir)
    print(f"[输入] ckpt: {ckpt.name} ({human_size(ckpt.stat().st_size)})", flush=True)
    print(f"[输入] pth : {pth.name} ({human_size(pth.stat().st_size)})", flush=True)
    print(f"[输出] 目录: {output_dir}", flush=True)
    print(f"[数据] GenieData: {data_dir}", flush=True)

    with pth.open("rb") as fh:
        head = fh.read(2)
    if head != b"PK":
        print("[信息] pth 含 GPT-SoVITS 自定义 2 字节前缀，Genie 会自动处理（不修改原文件）。", flush=True)

    size_variant = "v2ProPlus" if pth.stat().st_size > 150 * 1024 * 1024 else "v2"
    print(f"[信息] 按大小推测架构: {size_variant}（仅支持 V2 / V2ProPlus）", flush=True)

    try:
        import torch
        print(f"[环境] PyTorch {torch.__version__}", flush=True)
    except ImportError:
        print("[错误] 当前转换环境缺少 torch！", flush=True)
        sys.exit(1)

    try:
        import genie_tts as genie
    except ImportError as exc:
        print(f"[错误] 当前转换环境缺少 genie-tts 或其依赖: {exc}", flush=True)
        sys.exit(1)

    ver = read_sovits_version(pth)
    if ver:
        print(f"[检查] pth config version = {ver}", flush=True)
        if ver not in ("v2", "v2proplus"):
            print(f"[错误] 不支持的架构: {ver}（Genie ONNX 仅支持 V2 / V2ProPlus）", flush=True)
            sys.exit(2)

    if args.check_only:
        print(f"[完成] 检查通过，可用于转换（{ver or size_variant}）。", flush=True)
        return

    # 把 Genie 转换 Cache 放到输出父目录的临时工作目录，避免污染别处
    work_cwd = output_dir.parent
    work_cwd.mkdir(parents=True, exist_ok=True)
    os.chdir(work_cwd)

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"{output_dir.name}_tmp_", dir=str(work_cwd)))
    try:
        print("[转换] 开始转换 ONNX，请稍候（通常约 10~60 秒）...", flush=True)
        genie.convert_to_onnx(
            torch_ckpt_path=str(ckpt),
            torch_pth_path=str(pth),
            output_dir=str(tmp_dir),
        )
        missing = [n for n in REQUIRED_OUTPUTS if not (tmp_dir / n).is_file()]
        if missing:
            print("[错误] 转换产物不完整，缺少：", flush=True)
            for m in missing:
                print(f"  - {m}", flush=True)
            sys.exit(1)
        commit_output_dir(tmp_dir, output_dir, args.force)
    except SystemExit:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
    except Exception as exc:
        print(f"[错误] 转换失败: {exc}", flush=True)
        shutil.rmtree(tmp_dir, ignore_errors=True)
        sys.exit(1)

    total = 0
    print("\n[产物] 已生成 9 件套：", flush=True)
    for f in sorted(output_dir.rglob("*")):
        if f.is_file():
            sz = f.stat().st_size
            total += sz
            print(f"  {human_size(sz):>9}  {f.relative_to(output_dir)}", flush=True)
    print(f"\n[成功] 总计 {human_size(total)} -> {output_dir}", flush=True)

if __name__ == "__main__":
    main()
"""


def app_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def find_default_python() -> str:
    base = app_base_dir()
    candidates = [
        os.environ.get("GENIE_CONVERT_PYTHON", "").strip(),
        r"D:\Documents\AnacondaData\CondaEnvs\genie_convert\python.exe",
        str(Path.home() / ".conda" / "envs" / "genie_convert" / "python.exe"),
        r"C:\ProgramData\anaconda3\envs\genie_convert\python.exe",
        r"D:\ProgramData\anaconda3\envs\genie_convert\python.exe",
        str(base / "python.exe"),
    ]
    for c in candidates:
        if c and Path(c).is_file():
            return str(Path(c).resolve())
    return ""


def find_default_genie_data() -> str:
    base = app_base_dir()
    candidates = [
        os.environ.get("GENIE_DATA_DIR", "").strip(),
        str(base / "GenieData"),
        str(base.parent / "GenieData"),
        str(base / "resources" / "GenieData"),
        str(base / "win-unpacked" / "resources" / "GenieData"),
        r"D:\Download\SIREN\siren3D\SirenPet\GenieData",
    ]
    for c in candidates:
        if c and Path(c).is_dir():
            return str(Path(c).resolve())
    return ""


def find_unique_sibling(folder: Path, pattern: str) -> str:
    if not folder.is_dir():
        return ""
    hits = sorted(folder.glob(pattern))
    if len(hits) == 1:
        return str(hits[0].resolve())
    return ""


class ConverterApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.root.title(APP_TITLE)
        self.root.geometry("700x520")
        self.root.minsize(640, 460)

        self.ckpt_var = tk.StringVar()
        self.pth_var = tk.StringVar()
        self.out_var = tk.StringVar()
        self.py_var = tk.StringVar(value=find_default_python())
        self.data_var = tk.StringVar(value=find_default_genie_data())
        self.status_var = tk.StringVar(value="请选择 .ckpt 和 .pth 权重文件（仅支持 V2 / V2ProPlus）")

        self.log_queue: queue.Queue[str] = queue.Queue()
        self.worker_thread: threading.Thread | None = None
        self.running = False

        self._build_ui()
        self._poll_logs()

    def _build_ui(self) -> None:
        pad = {"padx": 10, "pady": 5}
        outer = ttk.Frame(self.root, padding=12)
        outer.pack(fill=tk.BOTH, expand=True)

        title = ttk.Label(outer, text="GPT-SoVITS → Genie ONNX 转换器", font=("Microsoft YaHei UI", 13, "bold"))
        title.pack(anchor=tk.W, pady=(0, 2))
        sub = ttk.Label(outer, text="选好 .ckpt 和 .pth 后点「开始转换」，自动生成 9 件套（原文件不会被修改）。", foreground="#555555")
        sub.pack(anchor=tk.W, pady=(0, 8))

        form = ttk.LabelFrame(outer, text="模型文件", padding=10)
        form.pack(fill=tk.X, pady=(0, 8))
        form.columnconfigure(1, weight=1)

        self._add_path_row(form, 0, "GPT (.ckpt)：", self.ckpt_var, self._pick_ckpt)
        self._add_path_row(form, 1, "SoVITS (.pth)：", self.pth_var, self._pick_pth)
        self._add_path_row(form, 2, "输出目录：", self.out_var, self._pick_out_dir)

        env_box = ttk.LabelFrame(outer, text="环境设置（已自动探测，通常无需修改）", padding=10)
        env_box.pack(fill=tk.X, pady=(0, 8))
        env_box.columnconfigure(1, weight=1)

        self._add_path_row(env_box, 0, "转换 Python：", self.py_var, self._pick_python)
        self._add_path_row(env_box, 1, "GenieData：", self.data_var, self._pick_data_dir)

        btn_row = ttk.Frame(outer)
        btn_row.pack(fill=tk.X, pady=(2, 8))

        self.check_btn = ttk.Button(btn_row, text="检查版本", command=lambda: self._start_task(check_only=True))
        self.check_btn.pack(side=tk.LEFT, padx=(0, 8))

        self.convert_btn = ttk.Button(btn_row, text="开始转换 ONNX", command=lambda: self._start_task(check_only=False))
        self.convert_btn.pack(side=tk.LEFT, padx=(0, 8))

        self.open_btn = ttk.Button(btn_row, text="打开输出目录", command=self._open_out_dir)
        self.open_btn.pack(side=tk.LEFT)

        status_lbl = ttk.Label(btn_row, textvariable=self.status_var, foreground="#2b579a")
        status_lbl.pack(side=tk.RIGHT)

        log_box = ttk.LabelFrame(outer, text="运行日志", padding=6)
        log_box.pack(fill=tk.BOTH, expand=True)

        self.log_text = scrolledtext.ScrolledText(
            log_box,
            wrap=tk.WORD,
            font=("Consolas", 9),
            state=tk.DISABLED,
            height=10,
        )
        self.log_text.pack(fill=tk.BOTH, expand=True)

        if not self.py_var.get():
            self._append_log("[提示] 未自动找到 genie_convert 的 python.exe，请手动选择。\n")
        if not self.data_var.get():
            self._append_log("[提示] 未自动找到 GenieData 目录，请手动选择。\n")

    def _add_path_row(self, parent: ttk.Frame, row: int, label: str, var: tk.StringVar, cmd) -> None:
        ttk.Label(parent, text=label, width=14, anchor=tk.E).grid(row=row, column=0, sticky=tk.E, padx=(0, 6), pady=4)
        entry = ttk.Entry(parent, textvariable=var)
        entry.grid(row=row, column=1, sticky=tk.EW, padx=(0, 6), pady=4)
        ttk.Button(parent, text="选择...", width=8, command=cmd).grid(row=row, column=2, pady=4)

    def _auto_fill_from_file(self, picked: Path, kind: str) -> None:
        folder = picked.parent
        if kind == "ckpt" and not self.pth_var.get().strip():
            match = find_unique_sibling(folder, "*.pth")
            if match:
                self.pth_var.set(match)
        elif kind == "pth" and not self.ckpt_var.get().strip():
            match = find_unique_sibling(folder, "*.ckpt")
            if match:
                self.ckpt_var.set(match)
        if not self.out_var.get().strip():
            self.out_var.set(str((folder / "onnx").resolve()))

    def _pick_ckpt(self) -> None:
        path = filedialog.askopenfilename(
            title="选择 GPT 权重文件 (.ckpt)",
            filetypes=[("GPT 权重", "*.ckpt"), ("所有文件", "*.*")],
        )
        if path:
            p = Path(path).resolve()
            self.ckpt_var.set(str(p))
            self._auto_fill_from_file(p, "ckpt")

    def _pick_pth(self) -> None:
        path = filedialog.askopenfilename(
            title="选择 SoVITS 权重文件 (.pth)",
            filetypes=[("SoVITS 权重", "*.pth"), ("所有文件", "*.*")],
        )
        if path:
            p = Path(path).resolve()
            self.pth_var.set(str(p))
            self._auto_fill_from_file(p, "pth")

    def _pick_out_dir(self) -> None:
        path = filedialog.askdirectory(title="选择 ONNX 输出文件夹")
        if path:
            self.out_var.set(str(Path(path).resolve()))

    def _pick_python(self) -> None:
        path = filedialog.askopenfilename(
            title="选择转换环境 python.exe（需安装 torch 与 genie-tts）",
            filetypes=[("Python", "python.exe"), ("所有文件", "*.*")],
        )
        if path:
            self.py_var.set(str(Path(path).resolve()))

    def _pick_data_dir(self) -> None:
        path = filedialog.askdirectory(title="选择 GenieData 目录")
        if path:
            self.data_var.set(str(Path(path).resolve()))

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
        state = tk.DISABLED if flag else tk.NORMAL
        self.check_btn.configure(state=state)
        self.convert_btn.configure(state=state)

    def _start_task(self, check_only: bool) -> None:
        if self.running:
            return
        ckpt = self.ckpt_var.get().strip()
        pth = self.pth_var.get().strip()
        out_dir = self.out_var.get().strip()
        py_exe = self.py_var.get().strip()
        data_dir = self.data_var.get().strip()

        if not ckpt or not Path(ckpt).is_file():
            messagebox.showwarning(APP_TITLE, "请先选择有效的 .ckpt 文件。")
            return
        if not pth or not Path(pth).is_file():
            messagebox.showwarning(APP_TITLE, "请先选择有效的 .pth 文件。")
            return
        if not out_dir:
            out_dir = str((Path(pth).parent / "onnx").resolve())
            self.out_var.set(out_dir)
        if not py_exe or not Path(py_exe).is_file():
            messagebox.showwarning(APP_TITLE, "请选择有效的转换环境 python.exe（需安装 torch 和 genie-tts）。")
            return
        if not data_dir or not Path(data_dir).is_dir():
            messagebox.showwarning(APP_TITLE, "请选择有效的 GenieData 目录。")
            return

        force = False
        out_path = Path(out_dir)
        if not check_only and out_path.exists() and out_path.is_dir() and any(out_path.iterdir()):
            ok = messagebox.askyesno(
                APP_TITLE,
                f"输出目录非空：\n{out_dir}\n\n是否自动将旧目录重命名备份后继续转换？",
            )
            if not ok:
                return
            force = True

        self.log_text.configure(state=tk.NORMAL)
        self.log_text.delete("1.0", tk.END)
        self.log_text.configure(state=tk.DISABLED)

        self._set_running(True, "正在检查..." if check_only else "正在转换...")
        self.worker_thread = threading.Thread(
            target=self._run_worker,
            args=(py_exe, ckpt, pth, out_dir, data_dir, check_only, force),
            daemon=True,
        )
        self.worker_thread.start()

    def _run_worker(
        self,
        py_exe: str,
        ckpt: str,
        pth: str,
        out_dir: str,
        data_dir: str,
        check_only: bool,
        force: bool,
    ) -> None:
        tmp_script = None
        rc = -1
        try:
            fd, tmp_script = tempfile.mkstemp(prefix="genie_onnx_worker_", suffix=".py")
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(WORKER_SCRIPT)

            cmd = [
                py_exe,
                "-u",
                tmp_script,
                "--ckpt", ckpt,
                "--pth", pth,
                "--output-dir", out_dir,
                "--genie-data", data_dir,
            ]
            if check_only:
                cmd.append("--check-only")
            if force:
                cmd.append("--force")

            env = os.environ.copy()
            env["GENIE_DATA_DIR"] = data_dir
            env["PYTHONIOENCODING"] = "utf-8"

            creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
                creationflags=creationflags,
            )
            assert proc.stdout is not None
            for line in proc.stdout:
                self.log_queue.put(line)
            proc.wait()
            rc = proc.returncode
        except Exception as exc:
            self.log_queue.put(f"\n[错误] 启动转换进程失败: {exc}\n")
        finally:
            if tmp_script and os.path.exists(tmp_script):
                try:
                    os.remove(tmp_script)
                except OSError:
                    pass
            self.root.after(0, lambda: self._on_finished(rc, check_only, out_dir))

    def _on_finished(self, rc: int, check_only: bool, out_dir: str) -> None:
        if rc == 0:
            self._set_running(False, "检查通过" if check_only else "转换完成！")
            if not check_only:
                if messagebox.askyesno(APP_TITLE, f"ONNX 转换成功！\n输出目录：\n{out_dir}\n\n是否现在打开输出文件夹？"):
                    self._open_out_dir()
            else:
                messagebox.showinfo(APP_TITLE, "检查通过！该模型可用于 Genie ONNX 转换。")
        else:
            self._set_running(False, f"失败（退出码 {rc}）")
            messagebox.showerror(APP_TITLE, f"操作未成功（退出码 {rc}），请查看下方日志。")

    def _poll_logs(self) -> None:
        while True:
            try:
                line = self.log_queue.get_nowait()
            except queue.Empty:
                break
            self._append_log(line)
        self.root.after(80, self._poll_logs)


def main() -> None:
    root = tk.Tk()
    try:
        ttk.Style().theme_use("vista")
    except Exception:
        pass
    ConverterApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
