"""Spike 2: the Pi handoff as a LangGraph graph whose checkpoints live in the Durable Object.

Nothing a run needs is kept on either container's disk:
- Graph checkpoints go to PhilRunner's storage (http://state.internal/save) after every step. If
  Phil's container dies, PhilRunner's alarm relaunches it and the graph resumes from its last
  checkpoint (same thread_id = item).
- After the clone and after each review, the sandbox's repo and Pi's session files are snapshotted
  into CodeSandbox's storage. If the sandbox dies, its start count changes; Phil restores the last
  snapshot and reruns the current Pi round, with --continue after round 1.

Every node can be re-entered after a crash, so each one checks what already happened first.
"""

import base64
import json
import os
import pickle
import shlex
import time
import traceback
import urllib.request
from collections import defaultdict
from typing import TypedDict

from langgraph.checkpoint.memory import InMemorySaver

from phil_spike.backend import REPO, STATS, bridge
from phil_spike.handoff import PI_DIR, ROUND_TIMEOUT_S, brief, feedback, phil_review, sh, summarize
from phil_spike.seams import OUT

STATE = "http://state.internal"


def log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def state_call(path: str, payload: dict) -> dict:
    request = urllib.request.Request(
        f"{STATE}{path}", data=json.dumps(payload).encode(), headers={"content-type": "application/json"},
        method="POST",
    )
    began = time.monotonic()
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.loads(response.read())
    finally:
        STATS.add(f"state{path}", time.monotonic() - began)


class DurableSaver(InMemorySaver):
    """InMemorySaver whose whole state is written to the Durable Object after every change.

    Good enough for a spike (the state is small). The product wants a row-per-checkpoint saver
    on the Durable Object's SQLite, so each write is a delta.
    """

    def __init__(self) -> None:
        super().__init__()
        self.max_bytes = 0
        saved = state_call("/load", {})["b64"]
        if saved:
            storage, writes, blobs = pickle.loads(base64.b64decode(saved))  # our own DO's data
            for thread, namespaces in storage.items():
                for ns, checkpoints in namespaces.items():
                    self.storage[thread][ns] = dict(checkpoints)
            self.writes.update(writes)
            self.blobs.update(blobs)

    def _persist(self) -> None:
        plain = {thread: {ns: dict(cps) for ns, cps in namespaces.items()} for thread, namespaces in self.storage.items()}
        payload = base64.b64encode(pickle.dumps((plain, dict(self.writes), dict(self.blobs)))).decode()
        self.max_bytes = max(self.max_bytes, len(payload))
        state_call("/save", {"b64": payload})

    def put(self, config, checkpoint, metadata, new_versions):
        result = super().put(config, checkpoint, metadata, new_versions)
        self._persist()
        return result

    def put_writes(self, config, writes, task_id, task_path=""):
        super().put_writes(config, writes, task_id, task_path)
        self._persist()


class RunState(TypedDict, total=False):
    round: int
    message: str
    rounds: list[dict]
    sandbox_starts: int
    recoveries: list[dict]
    next: str
    commit: str


def sandbox_starts() -> int:
    return bridge("/status", {})["starts"]


def recover_if_restarted(state: RunState, where: str) -> tuple[int, list[dict]]:
    """If the sandbox restarted since Phil last looked, put back the last snapshot."""
    recoveries = list(state.get("recoveries", []))
    starts = sandbox_starts()
    if starts != state["sandbox_starts"]:
        restored = bridge("/restore", {})
        log(f"sandbox restarted ({state['sandbox_starts']} -> {starts} starts) at {where}; restored {restored}")
        recoveries.append({"kind": "sandbox", "where": where, "restore": restored})
    return starts, recoveries


# ---- nodes -------------------------------------------------------------------------------------

def setup(state: RunState) -> RunState:
    from phil_spike.seams import clone

    clone_s = clone(os.environ["REPO_URL"])
    snap = bridge("/snapshot", {"label": "cloned"})
    log(f"cloned in {clone_s}s, snapshot {snap}")
    acceptance = json.loads(os.environ["ACCEPTANCE"])
    return {
        "round": 1, "message": brief(os.environ["TASK"], acceptance, os.environ["TEST_CMD"]), "rounds": [],
        "sandbox_starts": sandbox_starts(), "recoveries": [],
    }


def pi(state: RunState) -> RunState:
    number = state["round"]
    launches = 0
    began = time.monotonic()
    try:
        while True:
            # Checked before every look at Pi: a restarted sandbox has an empty disk, so restore first.
            starts, recoveries = recover_if_restarted(state, f"pi round {number}")
            state = {**state, "sandbox_starts": starts, "recoveries": recoveries}
            status = pi_status(number)
            if status == "exited":
                break
            if status == "absent":
                launches += 1
                launch_pi(number, state["message"], resume=number > 1)
                log(f"pi round {number} launched (launch {launches})")
            if time.monotonic() - began > ROUND_TIMEOUT_S:
                sh("pkill -f '[p]i --mode json' || true", 30)
                raise TimeoutError(f"pi round {number} ran past {ROUND_TIMEOUT_S}s")
            time.sleep(3)
    finally:
        bridge("/revoke", {})  # on every exit path; the token also expires on its own
    summary = read_pi(number)
    summary["launches"] = launches
    log(f"pi round {number} exited: {summary['stop_reasons']} session {summary['session_id']}")
    if set(summary["stop_reasons"]) <= {"error"}:
        raise RuntimeError(f"pi round {number} made no successful model call: {summary['last_error']}")
    rounds = [r for r in state["rounds"] if r["round"] != number] + [{"round": number, "message": state["message"], "pi": summary}]
    return {"rounds": rounds, "sandbox_starts": state["sandbox_starts"], "recoveries": state["recoveries"]}


def review(state: RunState) -> RunState:
    from phil.agents.invoke import ContractViolation

    number = state["round"]
    starts, recoveries = recover_if_restarted(state, f"review {number}")
    test_cmd = os.environ["TEST_CMD"]
    acceptance = json.loads(os.environ["ACCEPTANCE"])
    check = sh(test_cmd, 120)
    diff = sh("git add -N . && git diff HEAD", 60)["stdout"]
    record = dict(next(r for r in state["rounds"] if r["round"] == number))
    record["check"] = {"exit": check["exitCode"]}
    record["diff"] = diff[-2000:]
    review_answer = None
    try:
        review_answer, seconds = phil_review(CTX, os.environ["TASK"], acceptance, test_cmd, diff, check)
        record["review"] = {"s": seconds, **review_answer.model_dump(include={"verdict", "issues"})}
    except ContractViolation as exc:
        record["review"] = {"contract_violation": exc.problems}
    record["snapshot"] = bridge("/snapshot", {"label": f"after round {number}"})
    log(f"round {number} reviewed: check exit {check['exitCode']}, review {str(record['review'])[:120]}")
    rounds = [r if r["round"] != number else record for r in state["rounds"]]
    update: RunState = {"rounds": rounds, "sandbox_starts": starts, "recoveries": recoveries}
    if number == 1:
        message, kind = feedback(review_answer, check)
        record["feedback_kind"] = kind
        update |= {"round": 2, "message": message, "next": "pi"}
    else:
        update |= {"next": "commit"}
    return update


def commit(state: RunState) -> RunState:
    starts, recoveries = recover_if_restarted(state, "commit")
    done = sh("git log -1 --format=%s", 30)["stdout"].strip()
    if done != "SPIKE-001 (pi)":  # a re-entered node must not commit twice
        sh("git add -A && git -c user.name=phil -c user.email=phil@example.invalid commit -qm 'SPIKE-001 (pi)'", 60)
    shown = sh("git log --stat -1", 30)
    return {"commit": shown["stdout"][-1500:], "sandbox_starts": starts, "recoveries": recoveries}


# ---- Pi in the sandbox -------------------------------------------------------------------------

def files(number: int) -> tuple[str, str, str, str]:
    return tuple(f"{PI_DIR}/round-{number}.{ext}" for ext in ("txt", "jsonl", "err", "exit"))  # type: ignore[return-value]


def pi_status(number: int) -> str:
    _, _, _, exit_file = files(number)
    # "[p]i" so pgrep doesn't match this very shell, whose command line contains the pattern.
    answer = sh(f"test -s {exit_file} && echo exited || (pgrep -f '[p]i --mode json' > /dev/null && echo running || echo absent)", 30)
    return answer["stdout"].strip() or "absent"


def launch_pi(number: int, message: str, *, resume: bool) -> None:
    prompt, events, err, exit_file = files(number)
    sh(f"mkdir -p {PI_DIR}", 30)
    bridge("/upload", {"files": [{"path": prompt, "b64": base64.b64encode(message.encode()).decode()}]})
    token = bridge("/grant", {})["token"]
    flags = "--continue " if resume else ""
    command = (
        f"OPENROUTER_API_KEY={token} pi --mode json {flags}--provider openrouter "
        f"--model {shlex.quote(os.environ['PI_MODEL'])} \"$(cat {prompt})\""
    )
    inner = f"cd {REPO} && {command} > {events} 2> {err}; echo $? > {exit_file}"
    sh(f"setsid nohup bash -lc {shlex.quote(inner)} > /dev/null 2>&1 < /dev/null &", 30)


def read_pi(number: int) -> dict:
    _, events, err, exit_file = files(number)
    raw = bridge("/download", {"paths": [events, err, exit_file]})["results"]
    text = [base64.b64decode(r.get("b64", "")).decode(errors="replace") for r in raw]
    return {"exit": int(text[2].strip() or -1), "stderr": text[1][-800:], **summarize(text[0])}


# ---- main --------------------------------------------------------------------------------------

CTX = None


def main() -> None:
    global CTX
    OUT.mkdir(parents=True, exist_ok=True)
    began = time.monotonic()
    item = os.environ["ITEM"]
    result: dict = {"item": item, "worker": "pi", "runner": "durable"}
    try:
        from langgraph.graph import END, START, StateGraph

        from phil_spike.seams import agent_context, install_seams

        install_seams(item)
        CTX, conn = agent_context(item, [])
        saver = DurableSaver()
        config = {"configurable": {"thread_id": item}}
        resuming = saver.get_tuple(config) is not None
        log(f"phil process start: {'resuming from checkpoint' if resuming else 'fresh run'}")

        graph = StateGraph(RunState)
        graph.add_node("setup", setup)
        graph.add_node("pi", pi)
        graph.add_node("review", review)
        graph.add_node("commit", commit)
        graph.add_edge(START, "setup")
        graph.add_edge("setup", "pi")
        graph.add_edge("pi", "review")
        graph.add_conditional_edges("review", lambda s: s["next"], {"pi": "pi", "commit": "commit"})
        graph.add_edge("commit", END)
        app = graph.compile(checkpointer=saver)

        final = app.invoke(None if resuming else {}, config)
        result |= {
            "ok": True, "resumed_this_process": resuming, "rounds": final["rounds"], "commit": final["commit"],
            "recoveries": final["recoveries"], "checkpoint_max_bytes": saver.max_bytes,
            "phil_telemetry_this_process": [dict(row) for row in conn.execute("SELECT * FROM telemetry")],
        }
    except BaseException as exc:
        result["ok"] = False
        result["error"] = "".join(traceback.format_exception(exc))[-4000:]
    result["bridge"] = STATS.summary()
    result["process_wall_s"] = round(time.monotonic() - began, 1)
    (OUT / "result.json").write_text(json.dumps(result, indent=2, default=str))
    state_call("/done", {"ok": result["ok"]})
    log(f"done ok={result['ok']}")


if __name__ == "__main__":
    main()
