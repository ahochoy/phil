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
    from phil.agents.invoke import invoke_agent
    from phil.agents.registry import get_spec
    from phil.contracts.inputs import ImplementInput
    from phil.contracts.planning import Task
    from phil.packets import build_packet
    from phil_spike.backend import REPO, bridge
    from phil_spike.seams import agent_context, clone, install_seams

    item = os.environ["ITEM"]
    install_seams(item)
    clone_s = clone(os.environ["REPO_URL"])
    test_cmd = os.environ["TEST_CMD"]
    ctx, conn = agent_context(item, [test_cmd, "git add *", "git commit *"])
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
        "clone_s": clone_s,
        "agent_s": round(agent_s, 1),
        "contract": answer.model_dump(),
        "commit": commit["stdout"][-3000:] or commit["stderr"][-3000:],
        "telemetry": usage,
    }


if __name__ == "__main__":
    main()
