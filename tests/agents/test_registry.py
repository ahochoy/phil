import pytest

from phil.agents.registry import MOCKUP_MAX_MODEL_CALLS, SPECS, get_spec
from phil.agents.spec import DRAW_NOW, load_prompt
from phil.config import CHAT_ROLES, RUN_ROLES
from phil.contracts import Plan, PlanCritique, Review, TaskResult, TesterReport


def test_registry_covers_chat_and_run_roles():
    # Check registered agent names
    assert set(SPECS) == {
        "intake", "architect", "critic", "implementer", "tester", "reviewer", "btw", "route", "answer",
        "quick_implementer", "design", "mockup", "memory", "converse",
        "skill_labels",
    }
    # Check that agents reference the correct roles. "classifier", "answerer", "designer" and "memory"
    # are not checked chat or run roles, but "route", "answer", "design" and "memory" register them here.
    agent_roles = {spec.role for spec in SPECS.values()}
    assert agent_roles == set(CHAT_ROLES) | set(RUN_ROLES) | {"classifier", "answerer", "designer", "memory"}


@pytest.mark.parametrize(
    ("name", "out_contract"),
    [
        ("architect", Plan),
        ("critic", PlanCritique),
        ("implementer", TaskResult),
        ("tester", TesterReport),
        ("reviewer", Review),
    ],
)
def test_output_contracts(name, out_contract):
    assert get_spec(name).out_contract is out_contract


def test_only_implementers_and_tester_write_and_run_commands():
    writers = {name for name, spec in SPECS.items() if spec.writes_files}
    shell_users = {name for name, spec in SPECS.items() if "shell" in spec.tools}
    assert writers == {"implementer", "tester", "quick_implementer"}
    # The answerer, designer and converse agent have a shell too, but a read-only one: no project
    # allowlist or approvals.
    assert shell_users == writers | {"answer", "design", "mockup", "converse"}
    assert {name for name, spec in SPECS.items() if spec.read_only_shell} == {"answer", "design", "mockup", "converse"}


def test_the_capped_read_and_plan_agents_use_the_light_harness():
    light = {name for name, spec in SPECS.items() if spec.harness == "light"}
    assert light == {"answer", "quick_implementer", "design", "mockup", "architect", "converse"}
    assert all(spec.max_model_calls is None for spec in SPECS.values() if spec.harness != "light")


def test_answer_prompt_loads_without_the_shared_block():
    prompt = load_prompt(get_spec("answer"))
    assert prompt.startswith("# Role: Answerer")
    assert "## Self-check (required)" not in prompt


@pytest.mark.parametrize("name", ["architect", "critic", "implementer", "tester", "reviewer"])
def test_prompts_load_with_shared_block(name):
    prompt = load_prompt(get_spec(name))
    assert prompt.startswith("# ")
    assert "## Self-check (required)" in prompt


def test_intake_prompt_loads():
    # lean agent, so no self-check requirement
    prompt = load_prompt(get_spec("intake"))
    assert prompt.startswith("# ")
    assert "# Role: Intake" in prompt


def test_unknown_spec_raises():
    with pytest.raises(KeyError):
        get_spec("wizard")


def test_only_judging_and_intake_roles_use_the_lean_harness():
    lean = {name for name, spec in SPECS.items() if spec.harness == "lean"}
    assert lean == {"intake", "critic", "reviewer", "route", "memory", "skill_labels"}
    assert all(not SPECS[name].tools and not SPECS[name].writes_files for name in lean)


def test_tester_and_reviewer_prompts_cover_a_run_with_no_test_suite():
    tester = load_prompt(get_spec("tester"))
    assert "If `test_cmd` is empty, the project has no test suite" in tester
    reviewer = load_prompt(get_spec("reviewer"))
    assert "If `final_report.command` is empty, the project has no test suite" in reviewer


@pytest.mark.parametrize("name", ["architect", "implementer", "tester", "btw"])
def test_agents_with_tools_get_the_tool_guidance_and_command_evidence(name):
    prompt = load_prompt(get_spec(name))
    assert "## Working efficiently" in prompt
    assert "Explore with the file tools" in prompt
    assert "a command you actually ran" in prompt


@pytest.mark.parametrize("name", ["intake", "critic", "reviewer"])
def test_tool_less_agents_cite_their_input_and_get_no_tool_guidance(name):
    # A lean agent has no tools: telling it to explore with them, and to back claims with commands
    # it ran, made it invent commands that the evidence check then rejected.
    prompt = load_prompt(get_spec(name))
    assert "## Self-check (required)" in prompt
    assert "## Working efficiently" not in prompt
    assert "Explore with the file tools" not in prompt
    assert "a command you actually ran" not in prompt
    assert "leave `command` empty" in prompt


def test_reviewer_prompt_covers_work_done_by_an_external_agent():
    reviewer = load_prompt(get_spec("reviewer"))
    assert "another coding agent" in reviewer


def test_architect_prompt_has_task_sizing_rules():
    prompt = load_prompt(get_spec("architect"))
    assert "fewest tasks that keep each one independently verifiable" in prompt
    assert "Don't split a change to mirror patterns" in prompt


def test_implementer_prompt_leaves_files_read_to_phil():
    prompt = load_prompt(get_spec("implementer"))
    assert "Fill `worklog` in your output: files you changed and up to 5 short notes" in prompt
    assert "Phil records what you read." in prompt
    assert "files you read" not in prompt


def test_architect_prompt_warns_about_check_cmd_build_output():
    prompt = load_prompt(get_spec("architect"))
    assert "A `check_cmd` that writes build output relies on that output being gitignored" in prompt


def test_mockup_spec_is_read_only_designer():
    spec = get_spec("mockup")
    assert (spec.role, spec.harness, spec.read_only_shell, spec.writes_files) == ("designer", "light", True, False)
    assert spec.max_model_calls == MOCKUP_MAX_MODEL_CALLS == 8
    assert spec.tools == ("shell",) and spec.shared_prompt is False and spec.repo_context is True
    assert spec.cap_message == DRAW_NOW and "draw" in DRAW_NOW.lower()
    assert load_prompt(spec).startswith("# Role: Mockup")
