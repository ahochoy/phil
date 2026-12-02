import dataclasses
import logging
import sqlite3
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel, ValidationError

from phil.agents.evidence import check_evidence, drop_uncheckable_commands
from phil.agents.failures import tag_provider
from phil.agents.pricing import PriceBook, book_ids, default_price_book
from phil.agents.providers import ProviderSpec, estimate_cost, provider_for_model, split_model
from phil.agents.reminder import reminder_count
from phil.agents.retry import MODEL_CALL_ATTEMPTS, call_with_retry
from phil.agents.salvage import TEXT_LIMIT, salvage, summarise
from phil.agents.spec import AgentSpec
from phil.agents.tools import CommandLog, make_shell_tool
from phil.agents.usage import extract_usage
from phil.config import ConfigError, PhilConfig
from phil.contracts import Contract, Ref
from phil.memory.context import build_repo_context
from phil.packets import Packet
from phil.permissions.load import policy_or_fallback, trusted_shell
from phil.permissions.store import PolicySet
from phil.store.artifacts import ArtifactStore, artifact_name
from phil.store.parked import park
from phil.store.paths import ProjectPaths
from phil.store.telemetry import CallRow, CostSource, TelemetryRow, record, record_calls, weakest

if TYPE_CHECKING:
    from phil.agents.collector import ModelCall  # imports langchain_core: kept out of import time
    from phil.skills.discover import Skill
    from phil.skills.runtime import SkillRuntime  # phil.skills.labels imports this module
    from phil.store.activity import ActivityLog

logger = logging.getLogger(__name__)

# `Callable[...]` can't express the keyword-only parameters; real factories (build_agent) and
# scripted ones (ScriptedAgentFactory/FakeAgentFactory) all accept
# `*, timeout_s: int = 180, provider: ProviderSpec | None = None, vision=None, sees=None, notice=None`
# (the fakes ignore all but `timeout_s`; see build_agent for the last three).
AgentFactory = Callable[[AgentSpec, str, Path | None, list[Callable[..., str]]], Any]


@dataclass
class AgentContext:
    config: PhilConfig
    conn: sqlite3.Connection
    layer: Literal["chat", "run"]
    run_id: str | None = None
    artifacts: ArtifactStore | None = None
    workdir: Path | None = None
    factory: AgentFactory | None = None
    sleep: Callable[[float], None] = time.sleep
    command_log: CommandLog | None = None
    extra_allow: tuple[str, ...] = ()
    approved: tuple[str, ...] = ()
    chat_id: str | None = None
    prices: PriceBook | None = None  # None: the process-wide default book, created on first use
    activity: "ActivityLog | None" = None  # the run's activity log: every tool call is recorded into it
    # Where the permission rules come from (permissions.load.policy_for). Without both, the shell
    # tool uses [shell] allow alone.
    repo_root: Path | None = None
    paths: ProjectPaths | None = None
    # The Repo context block (phil.memory.context) for repo-facing agents. None: build it fresh
    # from repo_root and paths at each call; "": no block.
    repo_context: str | None = None
    # Where a one-line notice for the feed goes, e.g. `↪ image: implementer runs on <vision model>`
    # (phil.agents.vision.VisionSwitch, at most once per agent run). None: nowhere.
    notice: Callable[[str], None] | None = None
    # The approved skills, found once per chat or run (phil.skills.runtime.load_runtime). None: no skills.
    skills: "SkillRuntime | None" = None


class ContractViolation(Exception):
    def __init__(self, agent: str, problems: list[str], rejected_path: str | None = None) -> None:
        super().__init__(agent, problems)
        self.agent = agent
        self.problems = problems
        self.rejected_path = rejected_path

    def __str__(self) -> str:
        return f"{self.agent} returned invalid output: {'; '.join(self.problems)}"


_default_prices: PriceBook | None = None
_default_prices_lock = threading.Lock()


def shared_price_book() -> PriceBook:
    """The process-wide price book, created on first use (its list is fetched only when a price is
    first asked for)."""
    global _default_prices
    with _default_prices_lock:
        if _default_prices is None:
            _default_prices = default_price_book()
        return _default_prices


def price_book_for(ctx: AgentContext) -> PriceBook:
    """The context's price book, else the process-wide one."""
    return ctx.prices if ctx.prices is not None else shared_price_book()


@dataclass
class _Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    cost_usd: float = 0.0
    tool_calls: dict[str, int] = field(default_factory=dict)
    cost_source: CostSource = "reported"
    calls: list[CallRow] = field(default_factory=list)
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0


def _book_ids(configured: str, provider: ProviderSpec | None, call_model: str | None) -> list[str]:
    """OpenRouter ids to price a call by. For an OpenRouter-kind provider (or none: the configured
    model is `openrouter:<id>`) the call's own reported model comes first — a deep agent's sub-agent,
    or a fallback route, can report a model from another vendor, and the book may know it — then the
    configured one. A direct provider is priced by its configured model (spec 2026-11-09 §4.2)."""
    name = split_model(configured)[1]
    if provider is not None and provider.kind != "openrouter":
        return book_ids(provider.kind, provider.base_url, name)
    if provider is None and not configured.startswith("openrouter:"):
        return []
    ids = [call_model] if call_model and "/" in call_model and call_model != name else []
    return [*ids, name]


def _estimate(ctx: AgentContext, configured: str, provider: ProviderSpec | None, call: "ModelCall") -> float | None:
    """A call's cost with none reported (spec 2026-11-09 §4.1): the provider's own prices
    (`[providers.x]`, or a built-in's such as Ollama's 0.0), then the price book, else `None` (unknown)."""
    if provider is not None:
        configured_cost = estimate_cost(provider, call.input_tokens, call.output_tokens)
        if configured_cost is not None:
            return configured_cost
    ids = _book_ids(configured, provider, call.model)
    price = price_book_for(ctx).find(ids) if ids else None
    if price is None:
        return None
    return price.cost(call.input_tokens, call.output_tokens, call.cache_read_tokens, call.cache_write_tokens)


def _priced_as(
    ctx: AgentContext, call: "ModelCall", configured: str, provider: ProviderSpec | None
) -> tuple[str, ProviderSpec | None, "ModelCall"]:
    """The configured model, provider and call to price `call` by: its own when another model served
    it (`call.provider` is set: the `vision` model, `call.model` its `provider:model`), else the agent's."""
    if call.provider is None or not call.model:
        return configured, provider, call
    try:
        spec: ProviderSpec | None = provider_for_model(ctx.config, call.model, "vision")
    except ConfigError:
        spec = None
    return call.model, spec, dataclasses.replace(call, model=split_model(call.model)[1])


def _usage(
    ctx: AgentContext, collector: Any, messages: list, configured: str, provider: ProviderSpec | None = None
) -> _Usage:
    """Callback totals win when the collector saw model calls; otherwise (scripted fakes) fall
    back to the usage on the returned messages."""
    tool_calls = dict(collector.tool_calls)
    if not collector.calls:
        usage = extract_usage(messages)
        return _Usage(usage.input_tokens, usage.output_tokens, usage.cost_usd, tool_calls)
    rows: list[CallRow] = []
    for model_call in collector.calls:
        source: CostSource
        if model_call.reported_cost is not None:
            cost, source = model_call.reported_cost, "reported"
        else:
            estimate = _estimate(ctx, *_priced_as(ctx, model_call, configured, provider))
            cost, source = (estimate, "estimated") if estimate is not None else (0.0, "unknown")
        rows.append(
            CallRow(
                model=model_call.model or configured,
                input_tokens=model_call.input_tokens,
                output_tokens=model_call.output_tokens,
                cost_usd=cost,
                cost_source=source,
            )
        )
    return _Usage(
        input_tokens=sum(row.input_tokens for row in rows),
        output_tokens=sum(row.output_tokens for row in rows),
        cost_usd=sum(row.cost_usd for row in rows),
        tool_calls=tool_calls,
        cost_source=weakest([row.cost_source for row in rows]),
        calls=rows,
        cache_read_tokens=sum(model_call.cache_read_tokens for model_call in collector.calls),
        cache_write_tokens=sum(model_call.cache_write_tokens for model_call in collector.calls),
    )


def _record_usage(ctx: AgentContext, row: TelemetryRow, usage: _Usage) -> None:
    telemetry_id = record(ctx.conn, row)
    if usage.calls:
        record_calls(ctx.conn, telemetry_id, usage.calls)


def _resolve_factory(ctx: AgentContext) -> AgentFactory:
    if ctx.factory is not None:
        return ctx.factory
    from phil.agents.factory import build_agent

    return build_agent


def _validate(spec: AgentSpec, raw: object) -> tuple[Contract | None, list[str]]:
    if raw is None:
        return None, ["no structured output was returned"]
    try:
        if isinstance(raw, spec.out_contract):
            return raw, []
        data = raw.model_dump() if isinstance(raw, BaseModel) else raw
        return spec.out_contract.model_validate(data), []
    except ValidationError as exc:
        problems = [f"{'.'.join(str(p) for p in err['loc']) or '<root>'}: {err['msg']}" for err in exc.errors()]
        return None, problems


RAW_TEXT_LIMIT = TEXT_LIMIT


def _last_ai_text(messages: list) -> str | None:
    """The text of the last AI message (a string, or the text parts of a content list), capped at
    `RAW_TEXT_LIMIT` characters; `None` when there is no AI message."""
    for message in reversed(messages):
        if getattr(message, "type", None) != "ai":
            continue
        content = getattr(message, "content", "")
        if isinstance(content, str):
            text = content
        else:
            parts = []
            for part in content or []:
                if isinstance(part, str):
                    parts.append(part)
                elif isinstance(part, dict) and part.get("type") == "text":
                    parts.append(str(part.get("text", "")))
            text = "".join(parts)
        return text[:RAW_TEXT_LIMIT]
    return None


def _is_structured_output_parse_error(exc: BaseException) -> bool:
    return any(cls.__name__ == "StructuredOutputValidationError" for cls in type(exc).__mro__)


def _retry_message(problems: list[str]) -> dict[str, str]:
    listed = "\n".join(f"- {problem}" for problem in problems)
    return {
        "role": "user",
        "content": f"Your previous output was rejected. Fix these problems and return the full output again:\n{listed}",
    }


def _images_as_paths(messages: list[dict[str, Any]], images: list[str]) -> list[dict[str, Any]]:
    """`messages` as saved in a `.retry.json` artifact: each image part becomes
    `{"type": "image", "path": <its file>}` (`images`, in the order they were sent), never base64.
    The messages themselves are left as they are."""
    paths = iter(images)
    saved: list[dict[str, Any]] = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, list):
            content = [
                {"type": "image", "path": next(paths, "(unknown)")}
                if isinstance(part, dict) and part.get("type") == "image"
                else part
                for part in content
            ]
            message = {**message, "content": content}
        saved.append(message)
    return saved


def _record_error(
    ctx: AgentContext,
    *,
    spec: AgentSpec,
    model: str,
    node: str,
    attempt: int,
    call: int,
    packet: Packet,
    started: float,
    usage: _Usage,
    retries: int,
) -> None:
    _record_usage(
        ctx,
        TelemetryRow(
            run_id=ctx.run_id,
            layer=ctx.layer,
            node=node,
            role=spec.role,
            model=model,
            attempt=attempt,
            packet_tokens=packet.tokens,
            input_tokens=usage.input_tokens,
            cache_read_tokens=usage.cache_read_tokens,
            cache_write_tokens=usage.cache_write_tokens,
            output_tokens=usage.output_tokens,
            latency_ms=int((time.monotonic() - started) * 1000),
            cost_usd=usage.cost_usd,
            outcome="error",
            call=call,
            chat_id=ctx.chat_id,
            model_calls=len(usage.calls),
            tool_calls=usage.tool_calls,
            retries=retries,
            cost_source=usage.cost_source,
        ),
        usage,
    )


def _shell_for(
    spec: AgentSpec,
    config: PhilConfig,
    workdir: Path,
    log: CommandLog,
    *,
    artifacts: ArtifactStore | None = None,
    log_prefix: str = "",
    extra_allow: tuple[str, ...] = (),
    approved: tuple[str, ...] = (),
    policy: PolicySet | None = None,
    repo_root: Path | None = None,
) -> Callable[[str], str]:
    """The shell tool for `spec`. A read-only spec gets no allow rules, plan commands or approvals:
    only the built-in reads run, and the deny rules still block (spec §4). The repo's own [shell]
    allow, pass_env and bash never apply here untrusted (R14): without a `policy`, the allow list
    is config's alone, and pass_env and bash are the repo's only when the policy says the user
    trusted them."""
    shell = trusted_shell(config, repo_root, policy)
    if spec.read_only_shell:
        shell, extra_allow, approved = shell.model_copy(update={"allow": []}), (), ()
        policy = dataclasses.replace(policy, allow=()) if policy is not None else None
    return make_shell_tool(
        workdir, shell, log, artifacts, log_prefix=log_prefix, extra_allow=extra_allow, approved=approved,
        policy=policy, read_only=spec.read_only_shell,
    )


def _vision_model(config: PhilConfig, model: str, timeout_s: int) -> tuple[str, Callable[[], Any]] | None:
    """The `[models] vision` model as (`provider:model`, a function building its chat model the way
    the agent's own model is built); None when it isn't set or is the agent's own model. Nothing is
    resolved or built here: VisionSwitch builds it on the first call that needs it, so a vision model
    whose provider or key is missing never fails a text-only run."""
    vision = config.vision_model()
    if not vision or vision == model:
        return None

    def build() -> Any:
        from phil.agents.factory import chat_model  # lazy: loads the LLM stack

        provider = provider_for_model(config, vision, "vision")
        return chat_model(vision, timeout_s, provider=provider, used_by=("vision",))

    return vision, build


SKILL_CUT_NOTE = "[skill text cut to fit]"


def _send_notice(ctx: AgentContext, line: str) -> None:
    if ctx.notice is None:
        return
    try:
        ctx.notice(line)
    except Exception:
        logger.debug("skill notice failed", exc_info=True)


def _with_skills(
    spec: AgentSpec, packet: Packet, ctx: AgentContext
) -> tuple[AgentSpec, Packet, Callable[..., str] | None]:
    """`spec`, `packet` and a `load_skill` tool (or None) with the skills for this agent's stages. A
    tool agent gets the list in its context and the tool; a lean agent gets up to two skills' text in
    its packet. The query is the goal, task or message in the packet's input (`skill_query`).
    Skills are optional: a failure here is logged and the agent runs without them."""
    runtime = ctx.skills
    if runtime is None:
        return spec, packet, None
    from phil.skills.runtime import MIN_CAP_FOR_SKILLS
    from phil.skills.select import AGENT_STAGES, offered, query_words, skill_query, skills_section, to_inline
    from phil.skills.tool import make_load_skill_tool

    if spec.name not in AGENT_STAGES:
        return spec, packet, None
    try:
        query = query_words(skill_query(packet))
        if spec.harness == "lean":
            chosen = to_inline(offered(runtime.catalog, runtime.cache, ctx.config, spec.name, query), query)
            return spec, _inline_skills(spec, packet, ctx, chosen), None
        if spec.max_model_calls is not None and spec.max_model_calls < MIN_CAP_FOR_SKILLS:
            return spec, packet, None
        listed = offered(runtime.catalog, runtime.cache, ctx.config, spec.name, query)
        if not listed:
            return spec, packet, None
        section = skills_section(listed)
        context = f"{spec.context.rstrip()}\n\n{section}" if spec.context else section
        tool = make_load_skill_tool(
            listed, role=spec.name, notice=ctx.notice, still_approved=runtime.still_approved
        )
        return dataclasses.replace(spec, context=context), packet, tool
    except Exception:
        logger.warning("skills: left out for %s after an error", spec.name, exc_info=True)
        return spec, packet, None


def _cut_skill_text(text: str) -> str:
    from phil.packets.packet import estimate_tokens
    from phil.skills.select import INLINE_TOKEN_CAP

    text = text.rstrip()
    if estimate_tokens(text) <= INLINE_TOKEN_CAP:
        return text
    return f"{text[: INLINE_TOKEN_CAP * 4].rstrip()}\n{SKILL_CUT_NOTE}"


def _inline_skills(spec: AgentSpec, packet: Packet, ctx: AgentContext, chosen: list["Skill"]) -> Packet:
    """`packet` with the chosen skills' SKILL.md text closing it, under one `## Skills` heading, as
    many as fit the role's budget (the last is dropped first). Never raises PacketTooLarge."""
    from phil.packets.packet import estimate_tokens
    from phil.skills.select import INLINED_TRUST_SENTENCE
    from phil.skills.tool import SKILL_CHANGED, SkillReadError, read_skill_file

    sections: list[tuple[str, str]] = []
    for skill in chosen:
        try:
            if ctx.skills is not None and not ctx.skills.still_approved(skill):
                raise SkillReadError(SKILL_CHANGED)
            text = read_skill_file(skill)
            if ctx.skills is not None and not ctx.skills.still_approved(skill):  # changed while it was read
                raise SkillReadError(SKILL_CHANGED)
        except SkillReadError as refusal:
            logger.info("skills: not inlining %s for %s: %s", skill.name, spec.name, refusal)
            continue
        sections.append((skill.name, f"## Skill: {skill.name}\n{_cut_skill_text(text)}"))
    budget = ctx.config.budget_for(spec.role).max_input_tokens
    base = estimate_tokens(packet.render())
    for count in range(len(sections), 0, -1):
        block = "\n\n".join(["## Skills", INLINED_TRUST_SENTENCE, *(text for _, text in sections[:count])]) + "\n"
        extra = f"{packet.extra_text.rstrip()}\n\n{block}" if packet.extra_text else block
        candidate = packet.model_copy(update={"extra_text": extra})
        cost = estimate_tokens(candidate.render()) - base
        if packet.tokens + cost > budget:
            continue
        for name, _ in sections[count:]:
            logger.info("skills: %s left out of %s's packet: no room in its budget", name, spec.name)
        candidate.tokens = packet.tokens + cost
        for name, _ in sections[:count]:
            _send_notice(ctx, f"Using skill {name} ({spec.name})")
        return candidate
    for name, _ in sections:
        logger.info("skills: %s left out of %s's packet: no room in its budget", name, spec.name)
    return packet


def invoke_agent(
    spec: AgentSpec,
    packet: Packet,
    ctx: AgentContext,
    *,
    node: str,
    task_id: str | None = None,
    call: int = 1,
    model: str | None = None,
    max_attempts: int = 2,
    transient_retries: bool = True,
) -> Contract:
    """Run `spec` on `packet`. `model` pins the model instead of the role's configured one;
    `max_attempts` bounds the contract retries (a rejected output gets another try); without
    `transient_retries`, a failed model call is not retried (`phil models check` uses one try)."""
    if "shell" in spec.tools and ctx.workdir is None:
        raise ValueError(f"{spec.name} needs a workdir for its shell tool")
    if packet.contract_type != spec.in_contract.__name__:
        raise ValueError(
            f"{spec.name} expects a {spec.in_contract.__name__} packet, got {packet.contract_type}"
        )
    if model is None:
        model = ctx.config.model_for(spec.role)
        provider = provider_for_model(ctx.config, model, ctx.config.model_owner(spec.role))
    else:
        provider = provider_for_model(ctx.config, model, spec.role)
    if spec.repo_context:
        text = ctx.repo_context
        if text is None and ctx.repo_root is not None and ctx.paths is not None:
            built = build_repo_context(ctx.repo_root, ctx.paths)
            for problem in built.problems:
                logger.info("repo context: %s", problem)  # R5: chat problems go to the log
            text = built.text
        if text:
            spec = dataclasses.replace(spec, context=text)
    # Before the packet is first written to the artifacts, so the saved packet is what the model saw.
    spec, packet, skill_tool = _with_skills(spec, packet, ctx)
    retry_attempts = MODEL_CALL_ATTEMPTS if transient_retries else 1
    log = ctx.command_log if ctx.command_log is not None else CommandLog()
    effective_node = node if call == 1 else f"{node}-c{call}"
    log_prefix = artifact_name(effective_node, task_id, 1)
    tools: list[Callable[..., str]] = []
    if "shell" in spec.tools and ctx.workdir is not None:
        # Loaded once per agent call, so a rule saved mid-run applies from the next call.
        # A read-only agent's tool takes only the deny rules, and its pass_env and bash still follow the trust.
        policy = None
        if ctx.repo_root is not None and ctx.paths is not None:
            policy = policy_or_fallback(ctx.repo_root, ctx.paths, ctx.config)
        tools.append(
            _shell_for(
                spec,
                ctx.config,
                ctx.workdir,
                log,
                artifacts=ctx.artifacts,
                log_prefix=log_prefix,
                extra_allow=ctx.extra_allow,
                approved=ctx.approved,
                policy=policy,
                repo_root=ctx.repo_root,
            )
        )
    if skill_tool is not None:
        tools.append(skill_tool)
    timeout_s = ctx.config.run.model_timeout_s
    vision = _vision_model(ctx.config, model, timeout_s)
    own_model, own_provider = model, provider

    def sees() -> bool | None:  # asked by VisionSwitch only when a call carries an image
        from phil.agents.vision import sees_images

        return sees_images(own_model, own_provider, price_book_for(ctx))

    agent = _resolve_factory(ctx)(
        spec, model, ctx.workdir, tools, timeout_s=timeout_s, provider=provider,
        vision=vision, sees=sees, notice=ctx.notice if vision is not None else None,
    )
    # lazy: keeps langchain out of module import
    from phil.agents.collector import UsageCollector
    from phil.agents.model_retry import TRACKER_KEY, ModelRetryTracker, model_call_retried

    messages: list[dict[str, Any]] = [{"role": "user", "content": packet.render_content()}]
    # The images render_content sent, in order (a missing one is left out of the content too).
    sent_images = [image for image in packet.images if Path(image).is_file()]
    problems: list[str] = []
    last_rejected_path: str | None = None
    for attempt in range(1, max_attempts + 1):
        name = artifact_name(effective_node, task_id, attempt)
        payload_messages = messages if attempt == 1 else [*messages, _retry_message(problems)]
        if ctx.artifacts is not None:
            ctx.artifacts.write("packets", name, packet)
            if attempt > 1:
                ctx.artifacts.write_json(
                    "packets", f"{name}.retry", {"messages": _images_as_paths(payload_messages, sent_images)}
                )
        started = time.monotonic()
        parse_problems: list[str] | None = None
        collector = UsageCollector(ignore_tools={spec.out_contract.__name__}, tool_paths=log.tool_paths)
        sleeps: list[float] = []

        def counting_sleep(delay: float) -> None:
            sleeps.append(delay)
            ctx.sleep(delay)

        # A failed model call is retried in place by the agent's model-retry middleware (sleeping
        # through `counting_sleep`); `call_with_retry` re-runs the whole agent only for a transient
        # error raised outside a wrapped model call (a fake agent, a summarisation call), never
        # again for one the middleware already handled.
        tracker = ModelRetryTracker(sleep=counting_sleep, attempts=retry_attempts)
        callbacks: list = [collector]
        activity_callback = None
        if ctx.activity is not None:
            from phil.agents.activity import ActivityCallback

            activity_callback = ActivityCallback(
                ctx.activity, task=task_id, role=spec.role, ignore_tools={spec.out_contract.__name__}
            )
            callbacks.append(activity_callback)
        try:
            try:
                result, _ = call_with_retry(
                    agent,
                    {"messages": payload_messages},
                    sleep=counting_sleep,
                    attempts=retry_attempts,
                    config={"callbacks": callbacks, "configurable": {TRACKER_KEY: tracker}},
                    retryable=lambda exc: not model_call_retried(exc),
                )
            finally:
                if activity_callback is not None:
                    try:
                        activity_callback.reset()  # the run tree is only needed while the agent runs
                    except Exception:
                        logger.debug("activity: resetting the run tree failed", exc_info=True)
            retries = len(sleeps)  # each retry — per model call or whole agent — sleeps exactly once
        except Exception as exc:
            retries = len(sleeps)
            if not _is_structured_output_parse_error(exc):
                _record_error(
                    ctx,
                    spec=spec,
                    model=model,
                    node=node,
                    attempt=attempt,
                    call=call,
                    packet=packet,
                    started=started,
                    usage=_usage(ctx, collector, [], model, provider),
                    retries=retries,
                )
                if provider is not None:
                    tag_provider(exc, provider)
                raise
            result = {}
            parse_problems = [f"structured output failed to parse: {exc}"]
        latency_ms = int((time.monotonic() - started) * 1000)
        if parse_problems is not None:
            output, problems = None, parse_problems
        else:
            output, problems = _validate(spec, result.get("structured_response"))
        outcome = "ok" if not problems else "invalid"
        if parse_problems is None and result.get("structured_response") is None:
            # The agent ended with no structured answer: a nearly-right one may be in its messages.
            salvaged, salvage_problems = salvage(
                result.get("messages", []),
                spec.out_contract.__name__,
                lambda data: _validate(spec, data)[1],
                frozenset(spec.out_contract.model_fields),
            )
            if salvaged is not None:
                output, problems = _validate(spec, salvaged.data)
                outcome = "salvaged"
                logger.debug("salvaged %s's answer (route: %s)", spec.name, salvaged.route)
            else:
                problems = ["no structured output was returned", *salvage_problems]
        if output is not None:
            if spec.harness == "lean":  # no tools: a cited command is a slip, not a false verification
                output = drop_uncheckable_commands(output)
            problems = check_evidence(
                output, commands=log.commands, workdir=ctx.workdir, tools=collector.tool_calls.keys()
            )
            if problems:
                outcome = "evidence_fail"
        usage = _usage(ctx, collector, result.get("messages", []), model, provider)
        _record_usage(
            ctx,
            TelemetryRow(
                run_id=ctx.run_id,
                layer=ctx.layer,
                node=node,
                role=spec.role,
                model=model,
                attempt=attempt,
                packet_tokens=packet.tokens,
                input_tokens=usage.input_tokens,
                cache_read_tokens=usage.cache_read_tokens,
                cache_write_tokens=usage.cache_write_tokens,
                output_tokens=usage.output_tokens,
                latency_ms=latency_ms,
                cost_usd=usage.cost_usd,
                outcome=outcome,
                call=call,
                chat_id=ctx.chat_id,
                model_calls=len(usage.calls),
                tool_calls=usage.tool_calls,
                retries=retries,
                cost_source=usage.cost_source,
                reminders=reminder_count(result.get("messages", [])),
            ),
            usage,
        )
        if problems and ctx.artifacts is not None:
            raw = result.get("structured_response")
            raw_data = raw.model_dump() if isinstance(raw, BaseModel) else raw
            record_fields: dict[str, Any] = {}
            if raw is None and parse_problems is None:
                # No structured output: keep what the model said instead, and how it ended, to diagnose it.
                raw_messages = result.get("messages", [])
                raw_data = _last_ai_text(raw_messages)
                record_fields = {
                    "last_messages": summarise(raw_messages),
                    "model_calls": len(usage.calls),  # the count telemetry records
                    "max_model_calls": spec.max_model_calls,
                }
            last_rejected_path = str(
                ctx.artifacts.write_json(
                    "outputs", f"{name}.rejected", {"raw": raw_data, "problems": problems, **record_fields}
                )
            )
        if output is not None and not problems:
            output_path = ""
            if ctx.artifacts is not None:
                output_path = str(ctx.artifacts.write("outputs", name, output))
            _record_self_check(output, ctx, spec=spec, node=node, task_id=task_id, output_path=output_path)
            return output
    raise ContractViolation(spec.name, problems, last_rejected_path)


def _record_self_check(
    output: Contract, ctx: AgentContext, *, spec: AgentSpec, node: str, task_id: str | None, output_path: str
) -> None:
    self_check = getattr(output, "self_check", None)
    if self_check is None:
        return
    if ctx.artifacts is not None and self_check.assumptions:
        ctx.artifacts.append_assumptions(node=node, task_id=task_id, assumptions=self_check.assumptions)
    for note in self_check.out_of_scope:
        park(
            ctx.conn,
            raised_by=spec.name,
            note=note,
            why_not_now=f"out of scope for {node}",
            source=Ref(label=f"{node} output", path=output_path),
            run_id=ctx.run_id,
        )
