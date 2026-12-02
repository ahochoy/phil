"""Spike 1b: Phil hands a whole ticket to Pi, then reviews the result (option A).

Phil writes the brief; Pi (an external coding agent) runs to completion inside the code sandbox;
Phil runs the check, reviews the diff with its own reviewer, and sends one feedback round back
into Pi's session. Pi's model calls go to https://openrouter.ai with a dummy key: the Worker's
sandbox outbound handler adds the real one, so the sandbox still holds no secret.

Inputs come from the environment (ITEM, REPO_URL, TASK, ACCEPTANCE, TEST_CMD, MODEL, PI_MODEL);
the result goes to /tmp/phil/result.json.
"""

import base64
import json
import os
import shlex
import time
import traceback

from phil_spike.seams import OUT

PI_DIR = "/tmp/pi"
ROUND_TIMEOUT_S = 900


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    result: dict = {"item": os.environ["ITEM"], "worker": "pi"}
    try:
        result |= run(result)
        result["ok"] = True
    except BaseException as exc:  # the spike reports every failure in its result file
        result["ok"] = False
        result["error"] = "".join(traceback.format_exception(exc))[-4000:]
    from phil_spike.backend import STATS

    result["bridge"] = STATS.summary()
    result["wall_s"] = round(time.monotonic() - started, 1)
    (OUT / "result.json").write_text(json.dumps(result, indent=2, default=str))


def run(result: dict) -> dict:
    from phil_spike.backend import REPO, bridge
    from phil_spike.seams import agent_context, clone, install_seams

    item = os.environ["ITEM"]
    test_cmd = os.environ["TEST_CMD"]
    acceptance = json.loads(os.environ["ACCEPTANCE"])
    install_seams(item)
    result["clone_s"] = clone(os.environ["REPO_URL"])
    ctx, conn = agent_context(item, [])
    result["rounds"] = []

    message = brief(os.environ["TASK"], acceptance, test_cmd)
    for number in (1, 2):
        round_info: dict = {"round": number, "message": message}
        result["rounds"].append(round_info)
        round_info["pi"] = run_pi(number, message, resume=number > 1)
        if set(round_info["pi"]["stop_reasons"]) <= {"error"}:
            raise RuntimeError(f"pi round {number} made no successful model call: {round_info['pi']['last_error']}")
        check = sh(test_cmd, 120)
        diff = sh("git add -N . && git diff HEAD", 60)["stdout"]
        round_info["check"] = {"exit": check["exitCode"], "stderr": check["stderr"][-500:]}
        round_info["diff"] = diff[-3000:]
        from phil.agents.invoke import ContractViolation

        try:
            review, review_s = phil_review(ctx, os.environ["TASK"], acceptance, test_cmd, diff, check)
            round_info["review"] = {"s": review_s, **review.model_dump(include={"verdict", "issues"})}
        except ContractViolation as exc:  # record it, and still exercise the feedback round
            review = None
            round_info["review"] = {"contract_violation": exc.problems}
        if number == 2:
            break
        message, round_info["feedback_kind"] = feedback(review, check)

    commit = bridge("/exec", {
        "command": "git add -A && git -c user.name=phil -c user.email=phil@example.invalid "
                   "commit -qm 'SPIKE-001 (pi)' && git log --stat -1",
        "cwd": REPO, "timeout_s": 60,
    })
    return {
        "commit": commit["stdout"][-3000:] or commit["stderr"][-3000:],
        "phil_telemetry": [dict(row) for row in conn.execute("SELECT * FROM telemetry")],
    }


def brief(task: str, acceptance: list[str], test_cmd: str) -> str:
    criteria = "\n".join(f"- {line}" for line in acceptance)
    return (
        "You are working on a ticket for Phil, a software factory. Make the change in this repository.\n\n"
        f"Task: {task}\n\nAcceptance criteria:\n{criteria}\n\n"
        f"Check: `{test_cmd}` must exit 0 when you are done. Run it yourself before finishing.\n\n"
        "Rules: change only what the task needs. Do not commit, push, or touch .git. "
        "End with a two-line summary of what you changed."
    )


def feedback(review, check: dict) -> tuple[str, str]:
    issues = review.issues if review is not None else []
    problems = [f"- [{issue.severity}] {issue.note}" for issue in issues if issue.severity != "minor"]
    if check["exitCode"] != 0:
        problems.insert(0, f"- The check failed (exit {check['exitCode']}).")
    if problems:
        return "Phil reviewed your change and needs these fixed:\n" + "\n".join(problems), "review"
    # Review approved on the first pass: send a scripted follow-up so the resume path still runs.
    return (
        "Phil checked the change. One follow-up from the ticket owner: add a third line to README "
        "that reads exactly `Reviewed by Phil`. Keep the check passing. Do not commit.",
        "scripted",
    )


def run_pi(number: int, message: str, *, resume: bool) -> dict:
    """Start Pi in the background in the sandbox, poll for its exit, then summarize its JSON events."""
    from phil_spike.backend import REPO, bridge

    prompt_path = f"{PI_DIR}/prompt-{number}.txt"
    bridge("/exec", {"command": f"mkdir -p {PI_DIR}", "cwd": "/", "timeout_s": 30})
    uploaded = bridge("/upload", {"files": [{"path": prompt_path, "b64": base64.b64encode(message.encode()).decode()}]})
    if uploaded["results"][0].get("error"):
        raise RuntimeError(f"prompt upload failed: {uploaded['results'][0]['error']}")
    events, err, exit_file = (f"{PI_DIR}/round-{number}.{ext}" for ext in ("jsonl", "err", "exit"))
    flags = "--continue " if resume else ""
    # A token valid only for this round: the Worker swaps it for the real key, then Phil revokes it.
    token = bridge("/grant", {})["token"]
    pi = (
        f"OPENROUTER_API_KEY={token} pi --mode json {flags}"
        f"--provider openrouter --model {shlex.quote(os.environ['PI_MODEL'])} \"$(cat {prompt_path})\""
    )
    inner = f"cd {REPO} && {pi} > {events} 2> {err}; echo $? > {exit_file}"
    # Detached, so the exec returns at once and the round survives this request.
    launch = f"setsid nohup bash -lc {shlex.quote(inner)} > /dev/null 2>&1 < /dev/null &"
    began = time.monotonic()
    try:
        bridge("/exec", {"command": launch, "cwd": REPO, "timeout_s": 30})
        while True:
            done = sh(f"cat {exit_file} 2>/dev/null", 30)
            if done["stdout"].strip():
                break
            if time.monotonic() - began > ROUND_TIMEOUT_S:
                sh("pkill -f '[p]i --mode json' || true", 30)
                raise TimeoutError(f"pi round {number} ran past {ROUND_TIMEOUT_S}s")
            time.sleep(3)
    finally:
        bridge("/revoke", {})  # on every exit path; the token also expires on its own
    wall_s = round(time.monotonic() - began, 1)
    raw = bridge("/download", {"paths": [events, err]})["results"]
    jsonl = base64.b64decode(raw[0].get("b64", "")).decode(errors="replace")
    stderr = base64.b64decode(raw[1].get("b64", "")).decode(errors="replace")
    (OUT / f"pi-round-{number}.jsonl").write_text(jsonl)
    return {"exit": int(done["stdout"].strip()), "wall_s": wall_s, "stderr": stderr[-1500:], **summarize(jsonl)}


def summarize(jsonl: str) -> dict:
    """Count Pi's events and add up the usage on its assistant messages (field names read defensively)."""
    kinds: dict[str, int] = {}
    usage: dict[str, float] = {}
    last_text = ""
    first_usage = None
    stops: dict[str, int] = {}
    last_error = None
    session_id = None
    for line in jsonl.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        kinds[event.get("type", "?")] = kinds.get(event.get("type", "?"), 0) + 1
        if event.get("type") == "session":
            session_id = event.get("id")
        message = event.get("message") or {}
        if event.get("type") == "message_end" and message.get("role") == "assistant":
            # Pi exits 0 even when every model call failed: the outcome is in stopReason.
            stop = message.get("stopReason", "?")
            stops[stop] = stops.get(stop, 0) + 1
            last_error = message.get("errorMessage") or last_error
            used = message.get("usage") or {}
            first_usage = first_usage or used
            for key, value in used.items():
                if isinstance(value, (int, float)):
                    usage[key] = usage.get(key, 0) + value
                elif isinstance(value, dict):  # e.g. a cost breakdown
                    for sub, amount in value.items():
                        if isinstance(amount, (int, float)):
                            usage[f"{key}.{sub}"] = usage.get(f"{key}.{sub}", 0) + amount
            texts = [part.get("text", "") for part in message.get("content", []) if isinstance(part, dict)]
            last_text = "".join(texts) or last_text
    return {
        "events": kinds,
        "tool_calls": kinds.get("tool_execution_start", 0),
        "usage": {key: round(value, 6) for key, value in usage.items()},
        "session_id": session_id,
        "stop_reasons": stops,
        "last_error": last_error,
        "usage_shape": first_usage,
        "final_text": last_text[-800:],
    }


def phil_review(ctx, task_text: str, acceptance: list[str], test_cmd: str, diff: str, check: dict):
    from phil.agents.invoke import invoke_agent
    from phil.agents.registry import get_spec
    from phil.contracts.inputs import ReviewInput
    from phil.contracts.planning import Plan, Task
    from phil.contracts.results import TestReport
    from phil.packets import build_packet

    task = Task(id="SPIKE-001", description=task_text, acceptance_criteria=acceptance, verify="check",
                check_cmd=test_cmd)
    plan = Plan(keyword="SPIKE", description="Ticket handed to Pi; Phil reviews.", tasks=[task], test_cmd=test_cmd)
    report = TestReport(
        command=test_cmd, passed=check["exitCode"] == 0, exit_code=check["exitCode"], log_path="(sandbox)",
        failures=[] if check["exitCode"] == 0 else [check["stderr"][-500:] or f"exit {check['exitCode']}"],
    )
    packet = build_packet("reviewer", ReviewInput(plan=plan, diff=diff, final_report=report), budget_tokens=24000)
    from dataclasses import replace

    from phil.agents.tools import CommandLog

    # Phil ran these two in the sandbox itself; record them so the reviewer may cite them as evidence.
    seeded = replace(ctx, command_log=CommandLog(commands=[test_cmd, "git diff HEAD"]))
    began = time.monotonic()
    review = invoke_agent(get_spec("reviewer"), packet, seeded, node="review", model=os.environ["MODEL"])
    return review, round(time.monotonic() - began, 1)


def sh(command: str, timeout_s: int) -> dict:
    from phil_spike.backend import REPO, bridge

    return bridge("/exec", {"command": command, "cwd": REPO, "timeout_s": timeout_s})


if __name__ == "__main__":
    main()
