"""Member-injection fix (2026-11-23): the per-task routing injection must not
teach a MEMBER a command the member guard refuses.

Real producer (route_task.TARGET_INJECTION_TEMPLATE + injection_slots_for_role
+ build_attachments_segment) rendered for a member; the consumer-side facts
(the member script allowlist) are read from the LIVE guard source, not copied.
Operator rendering is pinned byte-identical to HEAD (pre-landing, via
`git show HEAD:`) and to the literal operator sentences (permanent).
"""
from __future__ import annotations

import ast
import importlib.util
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

import route_task  # noqa: E402
from test_worker_scripts import REPO  # noqa: E402

GUARD = REPO / "pa" / "scripts" / "hooks" / "tenant-read-guard.py"
ROUTE_TASK_REL = "projects/voice-inbox/scripts/route_task.py"
TENANT = "t-1700000000009"
TASK = "vi-" + "9a" * 6


def member_allowlist_basenames() -> set[str]:
    """MEMBER_ALLOWED_REPO_SCRIPTS parsed out of the live guard source."""
    tree = ast.parse(GUARD.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and any(
                getattr(t, "id", None) == "MEMBER_ALLOWED_REPO_SCRIPTS" for t in node.targets):
            return {Path(p).name for p in ast.literal_eval(node.value)}
    raise AssertionError("MEMBER_ALLOWED_REPO_SCRIPTS not found in the guard")


def render(role: str, repo: str = "D:/repo", attachments: bool = True) -> str:
    slots = route_task.injection_slots_for_role(role, TENANT)
    att = route_task.build_attachments_segment(["D:/f/a.m4a"], role) if attachments else ""
    return route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id=TASK, reason="family ask", request_text="plan dinner", repo=repo,
        briefing="", framing="", attachments=att,
        device_segment=route_task.build_device_segment(
            "Android", "app", "Asia/Kolkata", "en-IN", role=role),
        work_contract=route_task.work_contract_for_framing("", role),
        **slots)


def test_member_injection_teaches_no_dead_commands():
    text = render("member")
    assert "self-reroute" not in text
    assert "pa auth" not in text
    assert "route_task.py" not in text
    assert "transcribe_voice" not in text
    # No `pa <subcommand>` command. The member frame's own PROHIBITION ("never
    # through the operator's channels or pa ping") is the one allowed mention.
    scan = text.replace(route_task.MEMBER_REQUESTER_FRAME.format(tenant_id=TENANT), "")
    assert not re.search(r"(?<![\w/.-])pa [a-z][a-z-]*", scan), re.findall(r"pa [a-z][a-z-]*", scan)
    assert "Answer the request where it is; this account's requests stay in its own inbox." in text
    assert ("If something needs a sign-in, password or code you don't have, ask the "
            "person with the task input question action; never stall.") in text


def test_every_script_the_member_injection_names_is_on_the_allowlist():
    allowed = member_allowlist_basenames()
    named = set(re.findall(r"([\w\-]+\.py)", render("member")))
    assert named, "the member injection names no script at all - the extraction is broken"
    assert named <= allowed, f"member injection names non-allowlisted scripts: {named - allowed}"


def test_the_scan_can_fail_on_the_operator_render():
    """Can-fail proof: the same scans MUST flag the operator render."""
    text = render("operator")
    assert "self-reroute" in text and "pa auth" in text and "route_task.py" in text
    assert {"route_task.py", "transcribe_voice.py"} <= set(re.findall(r"([\w\-]+\.py)", text))
    assert not set(re.findall(r"([\w\-]+\.py)", text)) <= member_allowlist_basenames()


def test_operator_clauses_are_heads_exact_sentences_and_expand_placeholders():
    text = render("operator", repo="R")
    assert ("If a tool needs authorization (URL, code, key, password, or an "
            "unanswerable yes/no): pa auth request with the shape, pa auth wait, "
            "then re-run non-interactively \u2014 never stall or ask in chat. "
            "Choose the topic autonomously \u2014 never ask which (torn: the closest "
            "match; state the reason); if it proves wrong mid-task, move it "
            "silently: python \"R/projects/voice-inbox/scripts/route_task.py\" "
            f"--task {TASK} --topic <chatId>_<threadId> --reason \"<one short plain "
            "line \u2014 where it was sent and why, in words; no internal ids or codes "
            "(AI-230, vi-, tt-, cr-, WP 1), no file paths, no tool names>\" "
            "--self-reroute \u2014 never ask in chat; further turns land in the new "
            "topic. Emit progress via task_telemetry.py") in text
    assert "{repo}" not in text and "{task_id}" not in text


def test_operator_attachments_suffix_unchanged_member_differs():
    op = route_task.build_attachments_segment(["D:/f/a.m4a"])
    assert op == route_task.build_attachments_segment(["D:/f/a.m4a"], "operator")
    assert op.endswith("can be transcribed with transcribe_voice.py. ")
    mem = route_task.build_attachments_segment(["D:/f/a.m4a"], "member")
    assert "transcribe_voice" not in mem and ".py" not in mem
    assert mem.endswith("ask the person what it says. ")
    assert route_task.build_attachments_segment([], "member") == ""


def test_operator_render_byte_identical_to_head():
    """Pre-landing: HEAD's own template + HEAD's own operator slots must render
    the same bytes as the working tree. Once HEAD carries the slots this is
    skipped (the literal pin above is the permanent guard)."""
    import pytest
    src = subprocess.run(["git", "show", f"HEAD:{ROUTE_TASK_REL}"], cwd=REPO,
                         capture_output=True, encoding="utf-8", errors="replace")
    if src.returncode != 0 or "self_reroute_clause" in src.stdout:
        pytest.skip("HEAD unavailable or already carries the slots")
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "route_task_head.py"
        p.write_text(src.stdout, encoding="utf-8")
        spec = importlib.util.spec_from_file_location("route_task_head", p)
        head = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(head)
    for attachments in (True, False):
        slots = head.injection_slots_for_role("operator", "")
        att = head.build_attachments_segment(["D:/f/a.m4a"]) if attachments else ""
        want = head.TARGET_INJECTION_TEMPLATE.format(
            task_id=TASK, reason="r", request_text="plan dinner", repo="D:/repo",
            briefing="B ", framing="", attachments=att, device_segment="",
            work_contract=head.ORIGINAL_WORK_CONTRACT, **slots)
        got = route_task.TARGET_INJECTION_TEMPLATE.format(
            task_id=TASK, reason="r", request_text="plan dinner", repo="D:/repo",
            briefing="B ", framing="",
            attachments=route_task.build_attachments_segment(["D:/f/a.m4a"]) if attachments else "",
            device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT,
            **route_task.injection_slots_for_role("operator", ""))
        assert got == want


def test_repo_path_holding_a_placeholder_literal_is_not_rescanned():
    """The slot-value expansion is ONE pass: a repo path that itself contains
    "{task_id}" keeps it verbatim (HEAD's single str.format pass)."""
    repo = "C:/w{task_id}x"
    text = render("operator", repo=repo)
    assert f'python "{repo}/projects/voice-inbox/scripts/route_task.py" --task {TASK} ' in text
