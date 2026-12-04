"""Final results are small; in-progress sources have no quota."""
import json
from pathlib import Path

import pytest

import crawl_preflight as cp
import crawl_retention as retention
from test_crawl_preflight import complete_fixture, fixture


def completed(tmp_path):
    record = complete_fixture(tmp_path, "luz-design")
    task = Path(cp.read(record)["task_root"])
    retention.register(task, tmp_path, "luz-design", None)
    huge = task / "raw" / "original.bin"
    with huge.open("wb") as stream:
        stream.truncate(9_000_000)
    return record, task, huge


def test_removes_all_sources_only_after_validated_conclusion(tmp_path):
    record, task, huge = completed(tmp_path)
    result = retention.finalize(task)
    assert result["status"] == "finalized"
    assert result["retained_bytes"] <= 5_000_000
    assert not (task / "raw").exists()
    assert not huge.exists()
    assert set(p.name for p in task.iterdir()) == {"luz-task.json", "conclusions", task.name + ".html"}
    assert not cp.validate_preflight(tmp_path, "luz-design")
    assert retention.finalize(task)["retained_bytes"] == result["retained_bytes"]
    assert "Originals deleted" not in (task / (task.name + ".html")).read_text(encoding="utf-8")


def test_pending_or_invalid_conclusion_preserves_originals(tmp_path):
    record, _, _ = fixture(tmp_path)
    task = Path(cp.read(record)["task_root"])
    retention.register(task, tmp_path, "luz-design", None)
    with pytest.raises(ValueError, match="结论|conclude"):
        retention.finalize(task)
    assert (task / "raw").exists()


def test_tampered_report_prevents_deletion(tmp_path):
    record, task, huge = completed(tmp_path)
    record.with_suffix(".html").write_text("not a conclusion", encoding="utf-8")
    with pytest.raises(ValueError, match="HTML|结论"):
        retention.finalize(task)
    assert huge.exists()


def test_oversized_final_result_preserves_sources_without_truncation(tmp_path, monkeypatch):
    _, task, huge = completed(tmp_path)
    monkeypatch.setattr(retention, "MAX_RETAINED_BYTES", 100)
    with pytest.raises(ValueError, match="5 MB|上限"):
        retention.finalize(task)
    assert huge.exists()


def test_active_capture_or_operation_blocks_cleanup(tmp_path):
    _, task, huge = completed(tmp_path)
    lock = task / "raw" / ".capture.lock"
    lock.write_text("active", encoding="utf-8")
    with pytest.raises(ValueError, match="进行|锁"):
        retention.finalize(task)
    assert huge.exists()


def test_shared_task_waits_for_every_registered_stage(tmp_path):
    _, task, huge = completed(tmp_path)
    other = tmp_path / "other"
    path, _, _ = fixture(other, caller="luz-dev", task_parent=task.parent, task_name=task.name)
    retention.register(task, other, "luz-dev", None)
    with pytest.raises(ValueError):
        retention.finalize(task)
    assert huge.exists() and path.exists()


def test_symlink_is_not_followed_or_deleted(tmp_path):
    _, task, huge = completed(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    saved = outside / "keep.txt"
    saved.write_text("keep", encoding="utf-8")
    link = task / "raw" / "redirect"
    import os
    if os.name == "nt":
        import subprocess
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(outside)], check=True, capture_output=True)
    else:
        link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError, match="链接|重定向"):
        retention.finalize(task)
    assert huge.exists() and saved.read_text(encoding="utf-8") == "keep"


def test_changed_final_conclusion_or_external_record_fails_check(tmp_path):
    record, task, _ = completed(tmp_path)
    retention.finalize(task)
    value = cp.read(record)
    value["findings"][0]["summary"] = "tampered"
    cp.write(record, value)
    assert cp.validate_preflight(tmp_path, "luz-design")


def test_partial_cleanup_can_resume_and_is_never_reported_complete(tmp_path, monkeypatch):
    _, task, huge = completed(tmp_path)
    original = Path.unlink
    def fail_one(path, *args, **kwargs):
        if path == huge:
            raise PermissionError("simulated file busy")
        return original(path, *args, **kwargs)
    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", fail_one)
        with pytest.raises(PermissionError):
            retention.finalize(task)
    assert cp.read(task / "luz-task.json")["retention"]["status"] == "finalizing"
    assert cp.validate_preflight(tmp_path, "luz-design")
    assert retention.finalize(task)["status"] == "finalized"
    assert not huge.exists()


def test_cli_conclude_automatically_finishes_and_preserves_readable_check(tmp_path):
    import subprocess
    import sys
    from test_evidence_policy import payload_for
    path, value, _ = fixture(tmp_path)
    task = Path(value["task_root"])
    payload = tmp_path / "findings.json"
    cp.write(payload, payload_for(value))
    run = subprocess.run([sys.executable, "-X", "utf8", str(cp.CLI.with_name("crawl_preflight.py")), "conclude",
                          "--session", str(tmp_path), "--caller", "luz-design", "--file", str(payload)],
                         capture_output=True, text=True, encoding="utf-8")
    assert run.returncode == 0, run.stdout + run.stderr
    result = json.loads(run.stdout)
    assert result["retention"]["status"] == "finalized"
    assert not (task / "raw").exists()
    assert not cp.validate_preflight(tmp_path, "luz-design")
    assert cp.status(tmp_path, "luz-design")["source_state"] == "deleted_after_verification"


def test_session_inside_task_resolves_compact_conclusion_after_raw_removal(tmp_path):
    import shutil
    record, task, _ = completed(tmp_path)
    value = cp.read(record)
    original = record
    # Build a real session inside the task while preserving the original source
    # paths and evidence logs. Re-conclude to bind its own report/template.
    shutil.copytree(original.parent, task / "raw" / "00-crawl")
    path = cp.record_path(task, "luz-design")
    cp.write(path, value)
    from test_evidence_policy import payload_for
    cp.conclude(task, "luz-design", payload_for(value))
    retention.register(task, task, "luz-design", None)
    retention.finalize(task)
    assert cp.record_path(task, "luz-design").parent == task / "conclusions"
    assert not cp.validate_preflight(task, "luz-design")
    assert cp.status(task, "luz-design")["retention"] == "finalized"


def test_task_local_review_is_not_discovered_as_another_stage(tmp_path):
    import shutil
    from test_evidence_policy import payload_for
    record, task, _ = completed(tmp_path)
    value = cp.read(record)
    shutil.copytree(record.parent, task / "raw" / "00-crawl")
    local = cp.record_path(task, "luz-design")
    cp.write(local, value)
    cp.conclude(task, "luz-design", payload_for(value))
    # Research reviews share these binding fields but are not stage records.
    cp.write(local.with_name("luz-design-research-review.json"), {
        "caller": "luz-design", "stage": None, "task_root": str(task),
        "candidate_reviews": [],
    })
    result = retention.finalize(task)
    assert result["status"] == "finalized"
    assert not (task / "raw").exists()
    assert not cp.validate_preflight(task, "luz-design")
    assert len(cp.task_marker(task)["retention"]["stages"]) == 2


def test_real_oversized_conclusion_is_rejected_without_deleting_source(tmp_path):
    from test_evidence_policy import payload_for
    record, value, _ = fixture(tmp_path)
    task = Path(value["task_root"])
    payload = payload_for(value)
    payload["findings"][0]["summary"] = "完整结论" * 500_000
    cp.conclude(tmp_path, "luz-design", payload)
    assert record.with_suffix(".html").stat().st_size > 5_000_000
    with pytest.raises(ValueError, match="5 MB"):
        retention.finalize(task)
    assert (task / "raw").is_dir()
    assert not (task / "luz-task.json").exists()


def test_finalized_task_cannot_be_reopened_or_have_its_record_invalidated(tmp_path):
    record, task, _ = completed(tmp_path)
    retention.finalize(task)
    before = record.read_bytes()
    with pytest.raises(ValueError, match="封存"):
        cp.run(tmp_path, "luz-design", "new topic", task=task, research="local", reason="fixture")
    with pytest.raises(ValueError, match="封存"):
        cp.review_init(tmp_path, "luz-design")
    with pytest.raises(ValueError, match="封存"):
        cp.supplement_init(tmp_path, "luz-design")
    assert record.read_bytes() == before
    assert not cp.validate_preflight(tmp_path, "luz-design")


def test_other_skills_can_validate_sealed_conclusions_via_dynamic_import(tmp_path):
    import importlib.util
    import sys
    _, task, _ = completed(tmp_path)
    retention.finalize(task)
    # Dev and Project load this validator by path without registering it in
    # sys.modules. Validation must keep that caller's module context.
    name = "_crawl_preflight_external_skill_fixture"
    spec = importlib.util.spec_from_file_location(name, cp.__file__)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert name not in sys.modules
    assert not module.validate_preflight(tmp_path, "luz-design")
    assert module.status(tmp_path, "luz-design")["verification"] == "sealed_conclusion"
