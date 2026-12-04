#!/usr/bin/env python3
"""Finalize verified research. Source storage is unlimited until finalization.

The retained HTML, conclusion JSON and small task receipt together must fit in
5 MB (decimal). No raw bodies, screenshots or downloads are retained. A receipt
attests to validation BEFORE deletion; it never claims to re-read deleted files.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import uuid

MAX_RETAINED_BYTES = 5_000_000
REGISTRY = "retention-stages.json"
LOCK = ".retention.lock"


def preflight():
    import crawl_preflight
    return crawl_preflight


def packed(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def safe_root(task):
    root = Path(os.path.abspath(task))
    if root == root.parent or root.resolve() != root or root.is_symlink() or root.is_junction():
        raise ValueError("任务目录不能是根目录、链接或重定向目录")
    if not root.is_dir():
        raise ValueError("任务目录不存在")
    return root


def scan(root):
    """Inspect every entry before deletion. Never follow a link or a junction."""
    files, directories = {}, []
    def visit(folder):
        for item in folder.iterdir():
            if item.is_symlink() or item.is_junction():
                raise ValueError(f"任务内有链接或重定向目录，未清理：{item}")
            stat = item.lstat()
            if item.is_dir():
                if item.name == ".git":
                    raise ValueError("任务包含 Git 工作区，拒绝清理")
                directories.append(item)
                visit(item)
            elif item.is_file():
                files[item.relative_to(root).as_posix()] = stat
            else:
                raise ValueError(f"任务内有特殊文件，未清理：{item}")
    visit(root)
    return files, directories


@contextmanager
def task_lock(root):
    root = safe_root(root)
    lock = root / LOCK
    try:
        handle = lock.open("x", encoding="utf-8")
    except FileExistsError:
        raise ValueError("任务正在封存或登记操作；异常中断后先核实进程已退出再清理 .retention.lock") from None
    try:
        with handle:
            handle.write(str(os.getpid()))
        yield
    finally:
        lock.unlink(missing_ok=True)


def register(task, session, caller, stage):
    cp = preflight()
    root = safe_root(task)
    with task_lock(root):
        scan(root)
        if cp.task_marker(root).get("retention"):
            raise ValueError("任务已封存或正在封存，请 begin --new 新建采集任务")
        file = root / "raw" / REGISTRY
        rows = cp.read(file) if file.exists() else []
        record = str(cp.record_path(session, caller, stage).resolve())
        rows = [row for row in rows if row["record"] != record]
        rows.append({"session": str(Path(session).resolve()), "caller": caller, "stage": stage, "record": record})
        cp.write(file, rows)


@contextmanager
def operation(task):
    """Protect a calling stage too: its logs/lock may live outside this task."""
    if task is None:
        yield
        return
    root = safe_root(task)
    lease = root / ".operations" / (str(uuid.uuid4()) + ".json")
    with task_lock(root):
        if preflight().task_marker(root).get("retention"):
            raise ValueError("任务已封存，请 begin --new 新建任务")
        lease.parent.mkdir(exist_ok=True)
        lease.write_bytes(packed({"pid": os.getpid(), "kind": "preflight"}))
    try:
        yield
    finally:
        lease.unlink(missing_ok=True)


def registrations(root):
    cp = preflight()
    file = root / "raw" / REGISTRY
    rows = cp.read(file) if file.is_file() else []
    # Legacy sessions inside this task are discoverable without guessing external
    # directories. External stages become known through run or conclude.
    folder = root / "raw" / "00-crawl"
    if folder.is_dir():
        known = {row["record"] for row in rows}
        for file in folder.glob("luz-*.json"):
            value = cp.read(file)
            caller, stage = value.get("caller"), value.get("stage")
            # Reviews and other companion files share the task bindings. Only
            # the canonical caller/stage filename identifies a stage record.
            if caller not in cp.CALLERS or file.name != f"{caller}{'-' + stage if stage else ''}.json":
                continue
            if value.get("task_root") and Path(value["task_root"]).resolve() == root and str(file.resolve()) not in known:
                rows.append({"session": str(root), "caller": value["caller"], "stage": value.get("stage"), "record": str(file.resolve())})
    return rows


def idle(root, files):
    cp = preflight()
    for name in files:
        if name != LOCK and (name.endswith(".lock") or name.startswith(".operations/") or re.search(r"\.(part|partial|crdownload|tmp)$", name)):
            raise ValueError(f"任务仍有进行中的操作或未释放的锁：{name}")
        if name.endswith(".json") and (Path(name).name.startswith("batch-") or "/tasks/" in name):
            if cp.read(root / name).get("status") in {"running", "starting"}:
                raise ValueError(f"任务仍在进行：{name}")
        if name.endswith("luz-task.json") and name not in {"luz-task.json", "raw/luz-task.json"}:
            raise ValueError("目录中包含另一项爬取任务，拒绝清理")
    # Live workers outlive their CLI process. Their session state is private and
    # contains a token: inspect it locally; never include it in a receipt or log.
    state = Path(os.environ.get("LUZ_CRAWL_STATE") or cp.ROOT / "data" / "memory").resolve()
    live = Path.home() / ".luz-crawl" / "live" / sha(str(state).encode())[:16]
    if live.is_dir():
        for file in live.glob("*.json"):
            value = cp.read(file)
            if value.get("out") and Path(value["out"]).resolve() == root and value.get("status") in {"starting", "ready"}:
                raise ValueError("任务的 live 浏览器会话仍在进行，请先 live close")


def compact(value):
    fields = ("caller", "stage", "topic", "task_root", "research_mode", "min_sources", "started_at", "finished_at",
              "concluded_at", "scope", "findings", "gaps", "coverage", "blocking_gaps")
    result = {key: value[key] for key in fields if key in value}
    result.update(schema_version=4, kind="retained_conclusion", status="complete", source_state="deleted_after_verification")
    result["sources"] = [{key: source[key] for key in ("id", "url", "title", "captured_at", "manifest_sha256") if key in source}
                         for source in value["sources"]]
    return result


def conclusion_html(title, pages):
    cp = preflight()
    if len(pages) == 1:
        return pages[0]
    sections = []
    for page in pages:
        match = re.search(r"<main\b[^>]*>([\s\S]*?)</main>", page.decode("utf-8"))
        if not match:
            raise ValueError("结论 HTML 缺少正文，未清理")
        body = match[1].replace("<h2>", "<h3>").replace("</h2>", "</h3>")
        body = re.sub(r"<h1\b[^>]*>", "<h2>", body).replace("</h1>", "</h2>")
        sections.append("<section>" + body + "</section>")
    return cp._policy().design_library().render_reading(title, "".join(sections), style=cp.STYLE.read_text(encoding="utf-8")).encode("utf-8")


def receipt_errors(root, marker, *, final=True):
    cp = preflight()
    errors = []
    receipt = marker.get("retention", {})
    if receipt.get("status") != ("finalized" if final else "finalizing") or receipt.get("max_bytes") != MAX_RETAINED_BYTES:
        errors.append("结论尚未完成封存或上限不符")
    files, _ = scan(root)
    expected = receipt.get("files")
    if not isinstance(expected, dict) or not expected or not receipt.get("stages"):
        return errors + ["缺少结论封存清单"]
    for name, digest in expected.items():
        file = root / name
        if Path(name).is_absolute() or file.resolve().parent != (root / "conclusions" if name.startswith("conclusions/") else root) or name not in files:
            errors.append("结论文件缺失或路径越界")
        elif cp.digest(file) != digest:
            errors.append("结论文件哈希不符")
    if receipt.get("report") not in expected:
        errors.append("缺少汇总结论 HTML")
    if final:
        kept = {name: stat for name, stat in files.items() if name != LOCK}
        if set(kept) != set(expected) | {"luz-task.json"}:
            errors.append("封存目录含有额外文件或清理未完成")
        if sum(stat.st_size for stat in kept.values()) > MAX_RETAINED_BYTES:
            errors.append("最终保留结果超过 5 MB 上限")
    return errors


def sealed_errors(path, value):
    """None means normal raw verification; a list is final-receipt verification."""
    cp = preflight()
    root = safe_root(value["task_root"])
    marker = cp.task_marker(root)
    receipt = marker.get("retention")
    if not receipt:
        return None
    errors = receipt_errors(root, marker)
    entries = [row for row in receipt.get("stages", []) if row["caller"] == value.get("caller") and row.get("stage") == value.get("stage")
               and Path(path).resolve() in {Path(row["record"]).resolve(), (root / row["conclusion"]).resolve()}]
    if len(entries) != 1:
        return errors + ["结论未绑定本调用阶段"]
    entry = entries[0]
    compact_path = (root / entry["conclusion"]).resolve()
    expected = receipt["files"].get(entry["conclusion"]) if Path(path).resolve() == compact_path else entry["record_sha256"]
    if cp.digest(path) != expected:
        errors.append("结论记录哈希不符")
    if value.get("status") != "complete":
        errors.append("结论状态无效")
    errors.extend(cp.findings_errors(value, {s["id"] for s in value.get("sources", [])}))
    # Reports in a calling skill's session are conclusions too; do not discard
    # them, and continue detecting accidental edits there.
    original_page = Path(entry["report"])
    if not original_page.is_relative_to(root):
        if not original_page.is_file() or cp.digest(original_page) != entry["report_sha256"]:
            errors.append("调用方的结论 HTML 缺失或已变化")
    return errors


def completed_record(session, caller, stage):
    """Resolve a record formerly under raw/ after that raw directory is gone."""
    root = Path(session).resolve()
    file = root / "luz-task.json"
    if not file.is_file():
        return None
    receipt = preflight().read(file).get("retention", {})
    for row in receipt.get("stages", []):
        if row.get("session") == str(root) and row["caller"] == caller and row.get("stage") == stage:
            name = row["conclusion"]
            target = root / name
            if target.resolve().parent != root / "conclusions":
                raise ValueError("封存结论路径越界")
            return target
    return None


def finalize(task):
    cp = preflight()
    root = safe_root(task)
    with task_lock(root):
        files, directories = scan(root)
        marker = cp.task_marker(root)
        if marker.get("kind") != "task_archive" or marker.get("schema_version") != 1:
            raise ValueError("不是 Crawl 任务目录，拒绝清理")
        receipt = marker.get("retention")
        if receipt and receipt.get("status") == "finalized":
            errors = receipt_errors(root, marker)
            if errors:
                raise ValueError("; ".join(errors))
            return result(root, marker)
        idle(root, files)
        if not receipt:
            rows = registrations(root)
            if not rows:
                raise ValueError("尚无已核验结论，请先执行 crawl_preflight.py conclude")
            outputs, pages, stages = {}, [], []
            for row in rows:
                path = Path(row["record"])
                value = cp.read(path)
                if Path(value["task_root"]).resolve() != root:
                    raise ValueError("结论不属于此爬取任务")
                errors = cp.validate_preflight(row["session"], row["caller"], row.get("stage"))
                if errors:
                    raise ValueError("; ".join(errors))
                name = f"conclusions/{path.stem}-{sha(str(path).encode())[:12]}.json"
                outputs[name] = packed(compact(value))
                page = path.with_suffix(".html")
                pages.append(page.read_bytes())
                stages.append({**row, "record_sha256": cp.digest(path), "report": str(page),
                               "report_sha256": cp.digest(page), "conclusion": name})
            report = root.name + ".html"
            outputs[report] = conclusion_html(marker.get("title") or "爬取结论", pages)
            receipt = {"status": "finalizing", "max_bytes": MAX_RETAINED_BYTES, "verified_at": cp.now(),
                       "verification": "sources_validated_before_deletion", "source_state": "deleted_after_verification",
                       "report": report, "stages": stages, "files": {name: sha(data) for name, data in outputs.items()}}
            marker = {**marker, "delivery_layout": "conclusion_only_v1", "retention": receipt}
            # Budget BEFORE touching any source. The final status is shorter.
            retained = sum(len(data) for data in outputs.values()) + len(packed(marker))
            if retained > MAX_RETAINED_BYTES:
                raise ValueError(f"最终结论 {retained} 字节超过 5 MB 上限；请精简结论后重试，源文件未删除")
            for name, data in outputs.items():
                target = root / name
                if target.exists() and name != report and target.read_bytes() != data:
                    raise ValueError(f"结论目标已有其它内容，拒绝覆盖：{target}")
            for name, data in outputs.items():
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                temp = target.with_suffix(target.suffix + ".tmp")
                try:
                    with temp.open("xb") as stream:
                        stream.write(data)
                        stream.flush()
                        os.fsync(stream.fileno())
                    temp.replace(target)
                finally:
                    temp.unlink(missing_ok=True)
            # The receipt is the recovery journal. It is written only after every
            # retained file exists, before the first source is deleted.
            _write_marker(root, marker)
        errors = receipt_errors(root, marker, final=False)
        if errors:
            raise ValueError("; ".join(errors))
        files, directories = scan(root)
        keep = set(receipt["files"]) | {"luz-task.json", LOCK}
        for name, before in files.items():
            if name in keep:
                continue
            target = root / name
            if target.is_symlink() or target.is_junction() or target.resolve() != target:
                raise ValueError("源文件路径发生重定向，清理已停止")
            after = target.lstat()
            if (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns):
                raise ValueError("源文件在清理过程中被修改，清理已停止")
            target.unlink()
        for directory in sorted(directories, key=lambda p: len(p.parts), reverse=True):
            if directory == root / "conclusions":
                continue
            if directory.is_symlink() or directory.is_junction() or directory.resolve() != directory:
                raise ValueError("目录发生重定向，清理已停止")
            directory.rmdir()
        receipt["status"] = "finalized"
        _write_marker(root, marker)
        errors = receipt_errors(root, marker)
        if errors:
            receipt["status"] = "finalizing"
            _write_marker(root, marker)
            raise ValueError("; ".join(errors))
        return result(root, marker)


def _write_marker(root, marker):
    temp = root / "luz-task.json.tmp"
    try:
        with temp.open("xb") as stream:
            stream.write(packed(marker))
            stream.flush()
            os.fsync(stream.fileno())
        temp.replace(root / "luz-task.json")
    finally:
        temp.unlink(missing_ok=True)


def result(root, marker):
    files, _ = scan(root)
    return {"status": "finalized", "file": str(root / marker["retention"]["report"]),
            "retained_bytes": sum(stat.st_size for name, stat in files.items() if name != LOCK),
            "max_bytes": MAX_RETAINED_BYTES, "source_state": "deleted_after_verification"}


def attempt(task):
    """Automatic callers report a pending finalization honestly; raw is untouched."""
    try:
        return finalize(task)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        return {"status": "pending", "reason": str(exc), "max_bytes": MAX_RETAINED_BYTES}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task", type=Path)
    parser.add_argument("--attempt", action="store_true")
    args = parser.parse_args()
    try:
        value = attempt(args.task) if args.attempt else finalize(args.task)
        print(json.dumps(value, ensure_ascii=False))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(json.dumps({"status": "pending", "reason": str(exc)}, ensure_ascii=False))
        sys.exit(1)
