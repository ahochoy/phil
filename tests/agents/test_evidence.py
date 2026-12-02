import pytest

from phil.agents.evidence import check_evidence
from phil.agents.fake import FakeAgentFactory
from phil.agents.invoke import AgentContext, ContractViolation, invoke_agent
from phil.agents.registry import get_spec
from phil.contracts import Claim, TaskResult
from phil.store.parked import list_parked
from tests.agents.conftest import critique, self_check


def result(**overrides) -> TaskResult:
    values = dict(phase="red", summary="s", files_changed=[], tests_added=[], self_check=self_check())
    return TaskResult(**(values | overrides))


def test_claims_must_match_commands_run(tmp_path):
    output = result(self_check=self_check(evidence=[Claim(statement="tests fail", command="uv run pytest -q")]))
    assert check_evidence(output, commands=["uv run pytest -q"], workdir=None) == []
    problems = check_evidence(output, commands=[], workdir=None)
    assert problems == ["claimed command was never run: uv run pytest -q"]


def test_claims_match_by_shlex_tokens_ignoring_extra_whitespace():
    output = result(self_check=self_check(evidence=[Claim(statement="checked status", command="git status")]))
    assert check_evidence(output, commands=["git  status"], workdir=None) == []


def test_claims_without_commands_are_accepted():
    output = result(self_check=self_check(evidence=[Claim(statement="read the code")]))
    assert check_evidence(output, commands=[], workdir=None) == []


def test_claim_naming_a_called_file_tool_is_accepted():
    output = result(self_check=self_check(evidence=[Claim(statement="read it", command="read_file src/x.ts")]))
    assert check_evidence(output, commands=[], workdir=None, tools=["read_file"]) == []
    assert check_evidence(output, commands=[], workdir=None, tools=[]) == [
        "claimed command was never run: read_file src/x.ts"
    ]


def test_claim_naming_grep_is_accepted_by_either_tool_or_shell_command():
    output = result(self_check=self_check(evidence=[Claim(statement="grepped", command="grep egg src/")]))
    assert check_evidence(output, commands=[], workdir=None, tools=["grep"]) == []
    assert check_evidence(output, commands=["grep egg src/"], workdir=None, tools=[]) == []
    assert check_evidence(output, commands=[], workdir=None, tools=[]) == [
        "claimed command was never run: grep egg src/"
    ]


def test_unknown_shell_command_that_never_ran_is_still_rejected():
    output = result(self_check=self_check(evidence=[Claim(statement="ran it", command="uv run pytest -q")]))
    assert check_evidence(output, commands=[], workdir=None, tools=["read_file", "grep"]) == [
        "claimed command was never run: uv run pytest -q"
    ]


def test_claim_naming_run_shell_still_needs_a_matching_command():
    output = result(self_check=self_check(evidence=[Claim(statement="ran it", command="run_shell ls")]))
    assert check_evidence(output, commands=[], workdir=None, tools=["run_shell"]) == [
        "claimed command was never run: run_shell ls"
    ]
    assert check_evidence(output, commands=["run_shell ls"], workdir=None, tools=["run_shell"]) == []


def _claims(*commands: str) -> TaskResult:
    return result(self_check=self_check(evidence=[Claim(statement="ran it", command=c) for c in commands]))


def test_claim_prefixed_with_the_shell_tool_name_matches_the_command_it_ran():
    # From a live run (r-d1c7): the tester named the tool before each command it really ran.
    output = _claims("run_shell npm run build", "run_shell cat dist/index.html")
    ran = ["npm run build", "cat dist/index.html"]
    assert check_evidence(output, commands=ran, workdir=None, tools=["run_shell"]) == []


def test_claim_joining_commands_passes_only_when_every_part_ran():
    joined = _claims(
        "git status --short; git show --stat HEAD", "run_shell git show --stat HEAD ; run_shell git status --short"
    )
    ran = ["git status --short", "git show --stat HEAD"]
    assert check_evidence(joined, commands=ran, workdir=None) == []
    assert check_evidence(_claims("npm ci && npm test"), commands=["npm test"], workdir=None) == [
        "claimed command was never run: npm ci && npm test"
    ]


def test_claim_with_a_trailing_note_matches_the_command_before_it():
    output = _claims("cat dist/index.html (after running node build.mjs)")
    assert check_evidence(output, commands=["cat dist/index.html"], workdir=None) == []
    assert check_evidence(output, commands=[], workdir=None) == [
        "claimed command was never run: cat dist/index.html (after running node build.mjs)"
    ]


def test_tests_added_must_exist(tmp_path):
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "test_a.py").write_text("")
    output = result(tests_added=["tests/test_a.py", "tests/test_missing.py"])
    assert check_evidence(output, commands=[], workdir=tmp_path) == [
        "tests_added file does not exist: tests/test_missing.py"
    ]


def test_tests_added_outside_worktree_is_rejected(tmp_path):
    output = result(tests_added=["../outside.py", "tests/../../outside.py"])
    assert check_evidence(output, commands=[], workdir=tmp_path) == [
        "tests_added path is outside the worktree: ../outside.py",
        "tests_added path is outside the worktree: tests/../../outside.py",
    ]


def test_tests_added_with_a_leading_slash_is_read_from_the_worktree_root(tmp_path):
    # The file tools show the worktree root as "/", so models report paths that way.
    (tmp_path / "tests").mkdir()
    (tmp_path / "test_greet.py").write_text("")
    (tmp_path / "tests" / "test_a.py").write_text("")
    output = result(tests_added=["/test_greet.py", "/tests/test_a.py", "/etc/hosts"])
    assert check_evidence(output, commands=[], workdir=tmp_path) == [
        "tests_added file does not exist: /etc/hosts"
    ]


def _implementer_packet():
    from phil.contracts import ImplementInput, Task
    from phil.packets import build_packet

    task = Task(id="CALC-001", description="Add subtract", acceptance_criteria=["subtract(3, 1) == 2"])
    return build_packet("implementer", ImplementInput(task=task, phase="red", test_cmd="pytest"), budget_tokens=4000)


def _implementer_ctx(config, conn, artifacts, tmp_path, outputs):
    return AgentContext(
        config=config, conn=conn, layer="run", run_id="r-0001", artifacts=artifacts,
        factory=FakeAgentFactory(outputs), workdir=tmp_path,
    )


def test_evidence_failure_is_retried(config, conn, artifacts, tmp_path):
    bad = result(self_check=self_check(evidence=[Claim(statement="ran it", command="pytest")]))
    ctx = _implementer_ctx(config, conn, artifacts, tmp_path, [bad, result()])
    invoke_agent(get_spec("implementer"), _implementer_packet(), ctx, node="implement", task_id="CALC-001")
    outcomes = [row["outcome"] for row in conn.execute("SELECT outcome FROM telemetry ORDER BY id")]
    assert outcomes == ["evidence_fail", "ok"]


def test_assumptions_and_out_of_scope_are_recorded(config, conn, artifacts, critic_packet):
    output = critique(self_check=self_check(assumptions=["lat/lng are floats"], out_of_scope=["N+1 query in listings"]))
    ctx = AgentContext(
        config=config, conn=conn, layer="run", run_id="r-0001", artifacts=artifacts, factory=FakeAgentFactory([output])
    )
    invoke_agent(get_spec("critic"), critic_packet, ctx, node="critic")
    [entry] = artifacts.read_assumptions()
    assert (entry["node"], entry["assumption"]) == ("critic", "lat/lng are floats")
    [item] = list_parked(conn)
    assert (item.raised_by, item.note, item.run_id) == ("critic", "N+1 query in listings", "r-0001")
    assert item.source.path.endswith("critic-run-1.json")


def test_rejected_attempt_records_nothing(config, conn, artifacts, tmp_path):
    bad = result(
        self_check=self_check(
            assumptions=["from the rejected attempt"],
            out_of_scope=["rejected note"],
            evidence=[Claim(statement="ran it", command="pytest")],
        )
    )
    ctx = _implementer_ctx(config, conn, artifacts, tmp_path, [bad, result()])
    invoke_agent(get_spec("implementer"), _implementer_packet(), ctx, node="implement", task_id="CALC-001")
    assert artifacts.read_assumptions() == []
    assert list_parked(conn) == []


def test_two_evidence_failures_raise(config, conn, artifacts, tmp_path):
    bad = result(self_check=self_check(evidence=[Claim(statement="ran it", command="pytest")]))
    ctx = _implementer_ctx(config, conn, artifacts, tmp_path, [bad, bad])
    with pytest.raises(ContractViolation) as excinfo:
        invoke_agent(get_spec("implementer"), _implementer_packet(), ctx, node="implement", task_id="CALC-001")
    assert excinfo.value.problems == ["claimed command was never run: pytest"]
    outcomes = [row["outcome"] for row in conn.execute("SELECT outcome FROM telemetry ORDER BY id")]
    assert outcomes == ["evidence_fail", "evidence_fail"]


def test_tool_less_agent_command_is_moved_to_unverified_not_rejected(config, conn, artifacts, critic_packet):
    # A tool-less (lean) agent can't run anything, so a command it cites is a slip, not a false
    # verification: keep the claim, drop the command, note it, and don't spend a retry on it.
    slip = critique(self_check=self_check(evidence=[Claim(statement="diff adds subtract", command="inspect diff")]))
    ctx = AgentContext(
        config=config, conn=conn, layer="run", run_id="r-0001", artifacts=artifacts, factory=FakeAgentFactory([slip])
    )
    output = invoke_agent(get_spec("critic"), critic_packet, ctx, node="critic")
    [claim] = output.self_check.evidence
    assert (claim.statement, claim.command) == ("diff adds subtract", None)
    assert output.self_check.unverified == ["cited a command without running one: inspect diff"]
    outcomes = [row["outcome"] for row in conn.execute("SELECT outcome FROM telemetry ORDER BY id")]
    assert outcomes == ["ok"]


def test_claim_prefixed_with_the_shell_tool_name_and_a_colon_matches_the_command():
    # From local runs: "run_shell: git status" for a command the agent really ran.
    output = _claims("run_shell: git status", "run_shell: uv run pytest")
    ran = ["git status", "uv run pytest"]
    assert check_evidence(output, commands=ran, workdir=None, tools=["run_shell"]) == []


def test_shell_role_with_workdir_gets_run_shell(config, conn, artifacts, tmp_path):
    from phil.contracts import ImplementInput, Task, TaskResult
    from phil.packets import build_packet

    task = Task(id="CALC-001", description="Add subtract", acceptance_criteria=["subtract(3, 1) == 2"])
    packet = build_packet("implementer", ImplementInput(task=task, phase="red", test_cmd="pytest"), budget_tokens=4000)
    output = TaskResult(phase="red", summary="s", files_changed=[], tests_added=[], self_check=self_check())
    factory = FakeAgentFactory([output])
    ctx = AgentContext(
        config=config, conn=conn, layer="run", run_id="r-0001", artifacts=artifacts, factory=factory, workdir=tmp_path
    )
    invoke_agent(get_spec("implementer"), packet, ctx, node="implement", task_id="CALC-001")
    assert factory.tools_seen == [["run_shell"]]
