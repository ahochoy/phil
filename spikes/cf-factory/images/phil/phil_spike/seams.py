"""Shared by both runners: swap Phil's two seams to the sandbox, and build an agent context.

- deepagents' FilesystemBackend (the agent's read/edit tools) becomes a files-only view of the sandbox;
- phil.agents.tools.run_command (Phil's shell tool, after its permission check) runs in the sandbox.
"""

import shlex
import sqlite3
import time
from pathlib import Path

OUT = Path("/tmp/phil")


def install_seams(item: str) -> None:
    import deepagents.backends.filesystem as filesystem

    import phil.agents.tools as tools
    from phil.workspace.shell import ShellResult
    from phil_spike.backend import REPO, CloudflareSandbox, SandboxFiles, bridge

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


def agent_context(item: str, allow: list[str]):
    from phil.agents.invoke import AgentContext
    from phil.config import PhilConfig, ShellConfig
    from phil.store.artifacts import ArtifactStore
    from phil.store.db import connect

    workdir = Path("/tmp/worktree")  # local stand-in for the permission checks' root; files live in the sandbox
    workdir.mkdir(exist_ok=True)
    conn: sqlite3.Connection = connect(OUT / "phil.db")
    ctx = AgentContext(
        config=PhilConfig(shell=ShellConfig(allow=allow)), conn=conn, layer="run", run_id=f"spike-{item}",
        artifacts=ArtifactStore(OUT / "run"), workdir=workdir, repo_context="",
    )
    return ctx, conn


def clone(url: str) -> float:
    from phil_spike.backend import bridge

    began = time.monotonic()
    cloned = bridge("/clone", {"url": url}, timeout=600)
    if cloned["exitCode"] != 0:
        raise RuntimeError(f"clone failed: {cloned['stderr']}")
    return round(time.monotonic() - began, 1)
