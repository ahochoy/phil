"""Spike: run Phil's quick implementer headless, on a repo that lives in a Cloudflare Sandbox.

Phil's own code runs unchanged. Two seams are swapped at import time:
- deepagents' FilesystemBackend (the agent's read/edit tools) becomes CloudflareSandbox;
- phil.agents.tools.run_command (Phil's shell tool, after its permission check) runs the
  command in the sandbox instead of a local subprocess.

Inputs come from the environment (ITEM, TASK, ACCEPTANCE, TEST_CMD, MODEL); the result goes to
/tmp/phil/result.json for the Durable Object to read.
"""

import json
import os
import shlex
import sqlite3
import time
import traceback
from pathlib import Path

OUT = Path("/tmp/phil")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    result: dict = {"item": os.environ["ITEM"]}
    try:
        result |= run(started)
        result["ok"] = True
    except BaseException as exc:  # the spike reports every failure in its result file
        result["ok"] = False
        result["error"] = "".join(traceback.format_exception(exc))[-4000:]
    from phil_spike.backend import STATS

    result["bridge"] = STATS.summary()
    result["wall_s"] = round(time.monotonic() - started, 1)
    (OUT / "result.json").write_text(json.dumps(result, indent=2, default=str))


def run(started: float) -> dict:
    import deepagents.backends.filesystem as filesystem

    import phil.agents.tools as tools
    from phil.workspace.shell import ShellResult
    from phil_spike.backend import REPO, CloudflareSandbox, SandboxFiles, bridge

    item = os.environ["ITEM"]
    files = SandboxFiles(CloudflareSandbox(item))
    filesystem.FilesystemBackend = lambda root_dir=None, virtual_mode=False: files  # type: ignore[assignment]

    def remote_command(command, cwd, timeout_s, env=None, *, bash=None):
        began = time.monotonic()
        # Phil runs commands without a shell; quote each word so the sandbox does the same.
        argv = shlex.split(command)
        answer = bridge("/exec", {"command": shlex.join(argv), "cwd": REPO, "timeout_s": int(timeout_s)})
        return ShellResult(
            command=command,
            exit_code=answer["exitCode"],
            stdout=answer["stdout"],
            stderr=answer["stderr"],
            timed_out=answer.get("timedOut", False),
            duration_ms=int((time.monotonic() - began) * 1000),
        )

    tools.run_command = remote_command

    from phil.agents.invoke import AgentContext, invoke_agent
    from phil.agents.registry import get_spec
    from phil.config import PhilConfig, ShellConfig
    from phil.contracts.inputs import ImplementInput
    from phil.contracts.planning import Task
    from phil.packets import build_packet
    from phil.store.artifacts import ArtifactStore
    from phil.store.db import connect

    clone_s = time.monotonic()
    cloned = bridge("/clone", {"url": os.environ["REPO_URL"]}, timeout=600)
    clone_s = time.monotonic() - clone_s
    if cloned["exitCode"] != 0:
        raise RuntimeError(f"clone failed: {cloned['stderr']}")

    test_cmd = os.environ["TEST_CMD"]
    config = PhilConfig(shell=ShellConfig(allow=[test_cmd, "git add *", "git commit *"]))
    workdir = Path("/tmp/worktree")  # local stand-in for the permission checks' root; files live in the sandbox
    workdir.mkdir(exist_ok=True)
    conn: sqlite3.Connection = connect(OUT / "phil.db")
    artifacts = ArtifactStore(OUT / "run")
    ctx = AgentContext(
        config=config, conn=conn, layer="run", run_id=f"spike-{item}", artifacts=artifacts, workdir=workdir,
        repo_context="",
    )
    task = Task(
        id="SPIKE-001",
        description=os.environ["TASK"],
        acceptance_criteria=json.loads(os.environ["ACCEPTANCE"]),
        verify="check",
        check_cmd=test_cmd,
    )
    spec = get_spec("quick_implementer")
    packet = build_packet(
        "implementer", ImplementInput(task=task, phase="green", test_cmd=test_cmd), budget_tokens=24000
    )
    agent_s = time.monotonic()
    answer = invoke_agent(spec, packet, ctx, node="implement", task_id=task.id, model=os.environ["MODEL"])
    agent_s = time.monotonic() - agent_s

    commit = bridge("/exec", {
        "command": "git add -A && git -c user.name=phil -c user.email=phil@example.invalid "
                   "commit -qm 'SPIKE-001' && git log --stat -1",
        "cwd": REPO, "timeout_s": 60,
    })
    usage = [dict(row) for row in conn.execute("SELECT * FROM telemetry")]
    return {
        "clone_s": round(clone_s, 1),
        "agent_s": round(agent_s, 1),
        "contract": answer.model_dump(),
        "commit": commit["stdout"][-3000:] or commit["stderr"][-3000:],
        "telemetry": usage,
    }


if __name__ == "__main__":
    main()
