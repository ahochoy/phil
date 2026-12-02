from dataclasses import dataclass
from importlib.resources import files
from typing import Literal

from phil.contracts import Contract


# What a capped light agent is told once its model-call budget is spent (see phil.agents.factory).
ANSWER_NOW = "Your tool budget is used up. Answer now with what you have found, and say what you didn't check."
FINISH_NOW = (
    "Your tool budget is nearly used up. Finish the change now and return your result; say what you didn't get to."
)
PLAN_NOW = "Your tool budget is used up. Return your plan now from what you have read; note anything you didn't check."
PROPOSE_NOW ="Your tool budget is used up. Propose your approaches now from what you have read."
DRAW_NOW = "Your tool budget is used up. Draw your mockups now from what you have read."
REPLY_NOW = "Your tool budget is used up. Reply now with what you have read; don't read more."


@dataclass(frozen=True)
class AgentSpec:
    name: str
    role: str
    in_contract: type[Contract]
    out_contract: type[Contract]
    tools: tuple[str, ...] = ()
    writes_files: bool = False
    # "deep": deepagents with file tools, planning, and subagents, for roles that explore a repo.
    # "lean": a plain LangChain agent for roles that only judge their input; no unused tools or prompts.
    # "light": a plain LangChain agent with deepagents' file tools (read-only for writes_files=False)
    # and Phil's shell tool, but no sub-agent and no summarization: for short, bounded jobs.
    harness: Literal["deep", "lean", "light"] = "deep"
    # Append _shared.md (output discipline, the required self_check) to the role's prompt, then
    # _with_tools.md or, for a lean agent, _without_tools.md (how to back evidence).
    shared_prompt: bool = True
    read_only_shell: bool = False  # shell runs only M1's read-only commands (no project allowlist)
    max_model_calls: int | None = None  # light or deep: the last allowed call must answer
    cap_message: str = ANSWER_NOW  # with max_model_calls: the instruction added to the last allowed call
    # The prompt file's stem when it differs from `name`, for a spec that reuses another's prompt
    # (the quick implementer reads implementer.md).
    prompt_name: str | None = None
    # Whether invoke_agent gives this role the Repo context block, and the block it filled in
    # (load_prompt appends it). Empty: the prompt is exactly the role's own.
    repo_context: bool = False
    context: str = ""


def _read_prompt(filename: str) -> str:
    return files("phil.prompts").joinpath(filename).read_text(encoding="utf-8")


def load_prompt(spec: AgentSpec) -> str:
    own = _read_prompt(f"{spec.prompt_name or spec.name}.md").rstrip()
    text = own
    if spec.shared_prompt:
        # A lean agent has no tools: it cites its input as evidence and gets no tool guidance.
        tools_part = "_without_tools.md" if spec.harness == "lean" else "_with_tools.md"
        text = f"{own}\n\n{_read_prompt('_shared.md').rstrip()}\n\n{_read_prompt(tools_part).rstrip()}"
    if spec.context:
        text = f"{text}\n\n{spec.context.rstrip()}"
    return f"{text}\n"
