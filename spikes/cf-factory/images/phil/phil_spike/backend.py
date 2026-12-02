"""Spike: a deepagents sandbox backend that runs in a Cloudflare Sandbox.

Every call goes to http://sandbox.internal/..., which the Worker's outbound handler
intercepts and turns into an RPC on the item's CodeSandbox Durable Object. The agent sees
the repo at "/" (as with FilesystemBackend(virtual_mode=True)); the repo really lives at
/workspace/repo in the sandbox, so paths are mapped both ways here.
"""

import base64
import json
import time
import urllib.request
from dataclasses import dataclass, field

from deepagents.backends.protocol import BackendProtocol, ExecuteResponse, FileDownloadResponse, FileUploadResponse
from deepagents.backends.sandbox import BaseSandbox

BRIDGE = "http://sandbox.internal"
REPO = "/workspace/repo"


@dataclass
class CallStats:
    """Round-trip times of every bridge call, for the write-up."""

    calls: list[tuple[str, float]] = field(default_factory=list)

    def add(self, kind: str, seconds: float) -> None:
        self.calls.append((kind, seconds))

    def summary(self) -> dict:
        by_kind: dict[str, list[float]] = {}
        for kind, seconds in self.calls:
            by_kind.setdefault(kind, []).append(seconds)
        return {
            kind: {
                "count": len(times),
                "total_s": round(sum(times), 3),
                "median_ms": round(sorted(times)[len(times) // 2] * 1000, 1),
                "max_ms": round(max(times) * 1000, 1),
            }
            for kind, times in by_kind.items()
        }


STATS = CallStats()


def bridge(path: str, payload: dict, timeout: float = 300) -> dict:
    request = urllib.request.Request(
        f"{BRIDGE}{path}",
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    started = time.monotonic()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read())
    finally:
        STATS.add(path.strip("/"), time.monotonic() - started)


def to_sandbox(path: str) -> str:
    """Virtual "/src/x.py" to the real "/workspace/repo/src/x.py"."""
    if path.startswith(REPO):
        return path
    return REPO + "/" + path.lstrip("/") if path not in ("", "/") else REPO


def to_virtual(text: str) -> str:
    return text.replace(REPO + "/", "/").replace(REPO, "/")


class CloudflareSandbox(BaseSandbox):
    def __init__(self, item: str) -> None:
        self._item = item

    @property
    def id(self) -> str:
        return self._item

    def execute(self, command: str, *, timeout: int | None = None) -> ExecuteResponse:
        result = bridge("/exec", {"command": command, "cwd": REPO, "timeout_s": timeout or 120})
        output = result["stdout"] + (("\n" + result["stderr"]) if result["stderr"] else "")
        return ExecuteResponse(output=output, exit_code=result["exitCode"], truncated=False)

    def upload_files(self, files: list[tuple[str, bytes]]) -> list[FileUploadResponse]:
        payload = [{"path": to_sandbox(p), "b64": base64.b64encode(data).decode()} for p, data in files]
        results = bridge("/upload", {"files": payload})["results"]
        return [FileUploadResponse(path=p, error=r.get("error")) for (p, _), r in zip(files, results)]

    def download_files(self, paths: list[str]) -> list[FileDownloadResponse]:
        results = bridge("/download", {"paths": [to_sandbox(p) for p in paths]})["results"]
        return [
            FileDownloadResponse(
                path=p,
                content=base64.b64decode(r["b64"]) if r.get("b64") is not None else None,
                error=r.get("error"),
            )
            for p, r in zip(paths, results)
        ]

    # The helpers BaseSandbox builds on execute() take real paths, so map them in and out.
    def ls(self, path):
        return _map_result(super().ls(to_sandbox(path)))

    def read(self, file_path, *args, **kwargs):
        return super().read(to_sandbox(file_path), *args, **kwargs)

    def write(self, file_path, *args, **kwargs):
        return _map_result(super().write(to_sandbox(file_path), *args, **kwargs))

    def edit(self, file_path, *args, **kwargs):
        return _map_result(super().edit(to_sandbox(file_path), *args, **kwargs))

    def delete(self, file_path, *args, **kwargs):
        return _map_result(super().delete(to_sandbox(file_path), *args, **kwargs))

    def grep(self, pattern, path=None, *args, **kwargs):
        return _map_result(super().grep(pattern, to_sandbox(path or "/"), *args, **kwargs))

    def glob(self, pattern, path=None):
        return _map_result(super().glob(pattern, to_sandbox(path or "/")))


class SandboxFiles(BackendProtocol):
    """The file tools' view of the sandbox, without `execute`.

    deepagents refuses path permissions (Phil's .git and phil.toml write rules) on a backend that
    can run commands, since its `execute` tool would bypass them. Phil never gives agents that
    tool: commands go through Phil's own permission-checked shell tool. So the agent's file tools
    get this files-only view, and commands reach the sandbox through phil.agents.tools.run_command.
    """

    def __init__(self, sandbox: CloudflareSandbox) -> None:
        self._sandbox = sandbox

    def ls(self, path):
        return self._sandbox.ls(path)

    def read(self, file_path, *args, **kwargs):
        return self._sandbox.read(file_path, *args, **kwargs)

    def write(self, file_path, *args, **kwargs):
        return self._sandbox.write(file_path, *args, **kwargs)

    def edit(self, file_path, *args, **kwargs):
        return self._sandbox.edit(file_path, *args, **kwargs)

    def delete(self, file_path, *args, **kwargs):
        return self._sandbox.delete(file_path, *args, **kwargs)

    def grep(self, pattern, path=None, *args, **kwargs):
        return self._sandbox.grep(pattern, path, *args, **kwargs)

    def glob(self, pattern, path=None):
        return self._sandbox.glob(pattern, path)

    def upload_files(self, files):
        return self._sandbox.upload_files(files)

    def download_files(self, paths):
        return self._sandbox.download_files(paths)


def _map_result(result):
    """Rewrite every real path in a result object back to its virtual form."""
    if isinstance(result, str):
        return to_virtual(result)
    if isinstance(result, list):
        return [_map_result(item) for item in result]
    if isinstance(result, dict):
        return {key: _map_result(value) for key, value in result.items()}
    if hasattr(result, "__dataclass_fields__"):
        for name in result.__dataclass_fields__:
            setattr(result, name, _map_result(getattr(result, name)))
        return result
    return result
