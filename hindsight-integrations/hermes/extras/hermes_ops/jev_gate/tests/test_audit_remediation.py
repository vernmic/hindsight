"""Audit remediation contract tests for jev_gate selector, state, ledger and questions."""

import json
import re
import sqlite3
from copy import deepcopy
from datetime import datetime, timezone

import pytest

import jev_gate.selector as selector
from jev_gate import client, constants, ledger, write_gate


def _choices(question, selected, probabilities=None):
    options = list(question["criteria"])
    if probabilities is None:
        probabilities = {option: float(option == selected) for option in options}
    return {"type": "choice", "choice": selected, "probabilities": probabilities}


def make_decide(
    *,
    noul=0.95,
    memory_scores=None,
    seed=None,
    depth="few_facts",
    discovery="already_covered",
    filter_noul=0.99,
    axes=None,
    requested=None,
    resolved=None,
    recorded=None,
):
    axes = axes or {}

    def decide(state, questions, cfg, **kwargs):
        if recorded is not None:
            recorded.append({"state": state, "questions": questions})
        answers = {}
        for key, question in questions.items():
            if question["type"] == "noul":
                value = noul
                if key.startswith("memory_") and memory_scores is not None:
                    index = int(key.split("_", 1)[1])
                    match = re.search(r"`candidates\[(\d+)\]`", question["instructions"])
                    assert match, question["instructions"]
                    assert int(match.group(1)) == index
                    value = memory_scores.get(index, 0.1)
                elif key == "filter":
                    value = filter_noul
                answers[key] = {"type": "noul", "noul": value}
            else:
                if key in ("seed_forward", "seed_reverse"):
                    options = list(question["criteria"])
                    if seed is not None:
                        probabilities = seed(key, options)
                        selected = max(probabilities, key=probabilities.get)
                    else:
                        selected = "current_task"
                        probabilities = {option: float(option == selected) for option in options}
                    answers[key] = _choices(question, selected, probabilities)
                elif key == "depth":
                    answers[key] = _choices(question, depth)
                elif key == "discovery":
                    answers[key] = _choices(question, discovery)
                elif key in axes:
                    answers[key] = _choices(question, axes[key])
                else:
                    answers[key] = _choices(question, next(iter(question["criteria"])))
        result = {"answers": answers}
        if requested is not None:
            result["requested_model"] = requested
        if resolved is not None:
            result["resolved_model"] = resolved
        return result

    return decide


def cfg_for(**overrides):
    cfg = deepcopy(constants.DEFAULTS)
    cfg["mode"] = "enforced"
    cfg.update(overrides)
    return cfg


def history_for(item_text="recent item text"):
    return [{"role": "user", "content": item_text, "_row_id": 7}, {"role": "assistant", "content": "answer text"}]


def prepare_plan(
    monkeypatch,
    tmp_path,
    decide,
    *,
    user_message="fix current task",
    history=None,
    roster=None,
    cfg=None,
    turn_id="s:t1",
):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(client, "decide", decide)
    return selector.prepare(
        session_id="s",
        turn_id=turn_id,
        user_message=user_message,
        conversation_history=list(history) if history is not None else [],
        cfg=cfg or cfg_for(),
        roster=roster
        if roster is not None
        else [{"name": "debug", "trigger": "Use when debugging", "bytes": 999, "use_count": 4}],
    )


def fetch_rows(tmp_path, phase=None):
    with sqlite3.connect(tmp_path / "state.db") as db:
        if phase:
            rows = db.execute(
                "SELECT state_json,questions_json,result_json,outcome_json,metadata_json FROM jev_decisions WHERE phase=? ORDER BY id",
                (phase,),
            ).fetchall()
        else:
            rows = db.execute(
                "SELECT phase,state_json,questions_json,result_json,outcome_json,metadata_json FROM jev_decisions ORDER BY id"
            ).fetchall()
    return rows


@pytest.mark.parametrize("provider,age", [("hindsight", "Stored 2 days ago"), ("other", "unknown")])
def test_existing_provider_date_contract_is_used_only_for_hindsight(monkeypatch, tmp_path, provider, age):
    recorded = []
    monkeypatch.setattr(selector, "utcnow", lambda: datetime(2026, 12, 23, 12, tzinfo=timezone.utc))
    plan = prepare_plan(monkeypatch, tmp_path, make_decide(recorded=recorded))
    plan["select_results"](
        [
            {
                "provider": provider,
                "feed_hash": plan["feed"]["feed_hash"],
                "candidates": [{"id": "bank/existing", "text": "A prior decision", "date": "2026-12-21T23:00:00Z"}],
            }
        ]
    )
    assert recorded[1]["state"]["candidates"][0]["age"] == age
    metadata = json.loads(fetch_rows(tmp_path, "results")[0][4])
    basis = metadata["candidates"][0]["age_basis"]
    assert basis == ("hindsight.occurred_start_or_mentioned_at" if provider == "hindsight" else "unknown")


def test_index_binding_is_structural_for_memory_and_skill_questions(monkeypatch, tmp_path):
    recorded = []
    decide = make_decide(
        memory_scores={0: 0.05, 1: 0.95, 2: 0.05, 3: 0.95},
        recorded=recorded,
        resolved="typesafe/jev-1.13-20260917",
    )
    plan = prepare_plan(monkeypatch, tmp_path, decide, roster=[{"name": "alpha", "trigger": "trigger alpha"}])
    assert "`skills[0]`" in recorded[0]["questions"]["skill_0"]["instructions"]
    assert "Should skill alpha" not in recorded[0]["questions"]["skill_0"]["instructions"]
    distinct = ["zero text", "RELEVANT one", "two text", "RELEVANT three"]
    batch = {
        "candidates": [
            {"id": f"bank/{i}", "text": text, "date": None, "occurred_start": None, "mentioned_at": None}
            for i, text in enumerate(distinct)
        ],
        "error": None,
        "feed_hash": plan["feed"]["feed_hash"],
    }
    selected = plan["select_results"]([batch])
    assert "RELEVANT one" in selected and "RELEVANT three" in selected
    assert "zero text" not in selected and "two text" not in selected
    for i in range(4):
        assert re.search(rf"`candidates\[{i}\]`", recorded[1]["questions"][f"memory_{i}"]["instructions"])
        assert "candidate {" not in recorded[1]["questions"][f"memory_{i}"]["instructions"]


def test_write_gate_index_question_is_backticked_and_metadata_logged(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    captured = {}
    monkeypatch.setattr(write_gate, "preview", lambda proposal: {"example": {"skill_id": "example"}})
    monkeypatch.setattr(
        write_gate,
        "verified_marks",
        lambda evidence: [
            {"session_id": "a", "lineage_session_id": "a"},
            {"session_id": "b", "lineage_session_id": "b"},
        ],
    )

    def decide(state, questions, cfg, **kwargs):
        captured["questions"] = questions
        answers = {key: {"type": "noul", "noul": 0.05 if key.endswith("_contradiction") else 0.95} for key in questions}
        return {
            "answers": answers,
            "requested_model": cfg["model"],
            "resolved_model": cfg["model"],
        }

    monkeypatch.setattr(write_gate.client, "decide", decide)
    from tools import skill_provenance

    monkeypatch.setattr(skill_provenance, "is_unattended_review", lambda: True)
    cfg = cfg_for()
    cfg["write_gate"]["mode"] = "enforced"
    result = write_gate.judge_write(
        proposal={
            "action": "patch",
            "name": "example",
            "content": "x",
            "evidence": {"lesson": "l", "dimension": "d", "check": "c"},
        },
        session_id="s",
        cfg=cfg,
    )
    assert result["action"] == "allow"
    assert captured["questions"]
    assert all(q["instructions"].startswith("Judge only `skills[0]`.") for q in captured["questions"].values())
    rows = fetch_rows(tmp_path, "write")
    metadata = json.loads(rows[0][4])
    assert metadata["kind"] == "jev_calibration_v1"
    assert metadata["question_set"]["version"] == constants.QUESTION_SET_VERSION
    assert metadata["question_set"]["hash"] == ledger.question_hash(captured["questions"])
    assert metadata["models"]["requested"] == constants.MODEL
    assert metadata["models"]["resolved"] == constants.MODEL
    assert metadata["thresholds"]["status"] == "uncalibrated"
    assert metadata["turn"].startswith("s:write:")


def test_judge_state_keeps_only_phase_fields_and_ledger_keeps_provenance(monkeypatch, tmp_path):
    recorded = []
    decide = make_decide(recorded=recorded, resolved=constants.MODEL)
    history = [
        {"role": "user", "content": "old task", "_row_id": 11},
        {"role": "assistant", "content": "old answer", "_row_id": 12},
    ]
    roster = [
        {
            "name": "debug",
            "trigger": "Use when debugging",
            "category": "code",
            "ledger_writes": 2,
            "bytes": 1234,
            "use_count": 9,
            "view_count": 5,
            "last_used_at": "2026-12-01",
        }
    ]
    plan = prepare_plan(monkeypatch, tmp_path, decide, history=history, roster=roster)
    feed_state = recorded[0]["state"]
    assert set(feed_state) == {"current_task", "recent_items", "skills"}
    assert all(set(row) == {"role", "text"} for row in feed_state["recent_items"])
    assert all(set(row) == {"name", "trigger"} for row in feed_state["skills"])
    serialized = json.dumps(feed_state)
    for forbidden in (
        "session_id",
        "turn_ref",
        "turn_number",
        "registry",
        "policy_version",
        "bytes",
        "use_count",
        "view_count",
        "ledger_writes",
        "message_id",
        "truncated",
    ):
        assert forbidden not in serialized

    batch = {
        "provider": "hindsight",
        "candidates": [
            {
                "id": "hermes-ops/1",
                "bank": "hermes-ops",
                "text": "Useful prior fact",
                "tags": ["task:test"],
                "date": "2026-12-21",
                "occurred_start": "2026-12-21T10:00:00Z",
                "mentioned_at": "2026-12-22T10:00:00Z",
                "scores": {"semantic": 0.9},
                "query_path": "unfiltered",
            }
        ],
        "error": None,
        "feed_hash": plan["feed"]["feed_hash"],
        "query_provenance": [{"path": "unfiltered"}],
    }
    selected = plan["select_results"]([batch])
    assert "Useful prior fact" in selected
    result_state = recorded[1]["state"]
    assert set(result_state) == {"current_task", "recent_items", "candidates", "today_utc"}
    assert all(set(row) == {"role", "text"} for row in result_state["recent_items"])
    assert all(set(row) == {"id", "text", "age"} for row in result_state["candidates"])
    assert set(recorded[1]["questions"]) == {"memory_0"}

    feed_row = fetch_rows(tmp_path, "feed")[0]
    feed_metadata = json.loads(feed_row[4])
    assert feed_metadata["registry"] == constants.DEFAULTS["registry"]
    assert feed_metadata["roster"][0]["bytes"] == 1234
    assert feed_metadata["roster"][0]["use_count"] == 9
    assert feed_metadata["recent_items"][0]["message_id"] == 11
    assert feed_metadata["policy_version"] == constants.POLICY_VERSION
    assert "max_context_chars" in feed_metadata["budgets"]
    assert feed_metadata["question_set"]["hash"] == ledger.question_hash(recorded[0]["questions"])
    assert feed_metadata["turn"] == "s:t1"

    result_row = fetch_rows(tmp_path, "results")[0]
    result_metadata = json.loads(result_row[4])
    assert result_metadata["models"] == {"requested": constants.MODEL, "resolved": constants.MODEL}
    assert result_metadata["thresholds"]["status"] == "uncalibrated"
    assert result_metadata["question_set"]["version"] == constants.QUESTION_SET_VERSION
    assert result_metadata["provider_results"][0]["query_provenance"] == [{"path": "unfiltered"}]
    assert "candidates" not in result_metadata["provider_results"][0]
    assert result_metadata["feed"]["feed_hash"] == plan["feed"]["feed_hash"]
    evidence = result_metadata["candidates"][0]
    assert evidence["id"] == "hermes-ops/1"
    assert evidence["score"] == 0.95
    assert evidence["disposition"] == "selected"
    assert evidence["age"] == "unknown" or evidence["age"].endswith("ago") or evidence["age"] == "Stored 0 days ago"
    assert evidence["text_hash"] == __import__("hashlib").sha256(b"Useful prior fact").hexdigest()
    assert evidence["occurred_start"] == "2026-12-21T10:00:00Z"
    assert evidence["mentioned_at"] == "2026-12-22T10:00:00Z"
    assert evidence["age_basis"] in ("occurred_start", "mentioned_at", "unknown")


def test_relative_age_utc_fallback_future_and_day_boundary():
    now = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
    assert selector.age_info({"occurred_start": "2026-12-22T23:30:00-07:00"}, now) == (
        "Stored 0 days ago",
        "occurred_start",
    )
    assert selector.age_info({"occurred_start": "2026-12-23T01:00:00Z"}, now)[0] == "Stored 0 days ago"
    assert selector.age_info({"occurred_start": "2026-12-22T23:59:59Z"}, now)[0] == "Stored 1 day ago"
    newer = selector.age_info({"occurred_start": "2026-12-21T12:00:00Z"}, now)[0]
    older = selector.age_info({"occurred_start": "2026-12-18T12:00:00Z"}, now)[0]
    assert newer == "Stored 2 days ago" and older == "Stored 5 days ago"
    assert selector.age_info({"mentioned_at": "2026-12-20T00:00:00Z"}, now) == ("Stored 3 days ago", "mentioned_at")
    assert (
        selector.age_info({"occurred_start": "2026-12-21T00:00:00Z", "mentioned_at": "2026-12-22T00:00:00Z"}, now)[0]
        == "Stored 2 days ago"
    )
    assert selector.age_info({"date": "2026-12-22"}, now) == ("unknown", "unknown")
    assert selector.age_info({}, now) == ("unknown", "unknown")
    assert selector.age_info({"occurred_start": "2026-12-24T00:00:00Z"}, now)[0] == "in the future"
    assert selector.age_info({"occurred_start": "2026-12-23T13:00:00Z"}, now)[0] == "in the future"


def test_results_state_uses_code_computed_age_and_today_utc_once(monkeypatch, tmp_path):
    fixed = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(selector, "utcnow", lambda: fixed)
    recorded = []
    decide = make_decide(recorded=recorded, memory_scores={0: 0.9, 1: 0.1}, noul=0.9)
    plan = prepare_plan(monkeypatch, tmp_path, decide)
    batch = {
        "candidates": [
            {"id": "a", "text": "newer", "occurred_start": "2026-12-22T23:30:00-07:00"},
            {"id": "b", "text": "older", "occurred_start": "2026-12-18T12:00:00Z", "date": "2026-12-22"},
        ],
        "error": None,
        "feed_hash": plan["feed"]["feed_hash"],
    }
    plan["select_results"]([batch])
    state = recorded[1]["state"]
    assert state["today_utc"] == "2026-12-23"
    assert [row["age"] for row in state["candidates"]] == ["Stored 0 days ago", "Stored 5 days ago"]
    assert sum(1 for key in state if key == "today_utc") == 1


def test_seed_is_one_choice_forward_and_reverse_averaged_in_one_request(monkeypatch, tmp_path):
    recorded = []
    seed_calls = []

    def seed(key, options):
        seed_calls.append((key, list(options)))
        if key == "seed_forward":
            return {"recent_items[0]": 0.80, "recent_items[1]": 0.05, "recent_items[2]": 0.05, "current_task": 0.10}
        return {"current_task": 0.55, "recent_items[2]": 0.10, "recent_items[1]": 0.10, "recent_items[0]": 0.35}

    decide = make_decide(recorded=recorded, seed=seed)
    history = [{"role": "user", "content": "old seed text"}, {"role": "user", "content": "another old"}]
    plan = prepare_plan(monkeypatch, tmp_path, decide, history=history, user_message="fix current task")
    questions = recorded[0]["questions"]
    assert "seed_forward" in questions and "seed_reverse" in questions
    assert list(questions["seed_forward"]["criteria"]) == list(reversed(list(questions["seed_reverse"]["criteria"])))
    assert questions["seed_forward"]["instructions"] == questions["seed_reverse"]["instructions"]
    options = questions["seed_forward"]["criteria"]
    assert set(options) == {"recent_items[0]", "recent_items[1]", "recent_items[2]", "current_task"}
    assert all(isinstance(desc, str) and desc for desc in options.values())
    assert "`current_task`" in questions["seed_forward"]["instructions"]
    assert len(recorded) == 1 and len(seed_calls) == 2
    assert plan["feed"]["seed_choice"] == "recent_items[0]"
    assert plan["feed"]["seed_index"] == 0
    assert "old seed text" in plan["feed"]["query"]
    metadata = json.loads(fetch_rows(tmp_path, "feed")[0][4])
    assert metadata["seed"]["choice"] == "recent_items[0]"
    assert metadata["seed"]["averaged"]["recent_items[0]"] == pytest.approx(0.575)


def test_seed_current_task_alone_retrieves_and_seed_threshold_is_obsolete(monkeypatch, tmp_path):
    decide = make_decide(seed=lambda key, options: {option: float(option == "current_task") for option in options})
    cfg = cfg_for(seed_threshold=1.0)
    constants.validate_config(cfg)
    plan = prepare_plan(monkeypatch, tmp_path, decide, cfg=cfg)
    assert plan is not None and plan["feed"] is not None
    assert plan["feed"]["query"] == "fix current task"
    assert plan["feed"]["seed_choice"] == "current_task"
    assert plan["feed"]["seed_index"] is None


def test_coverage_removed_and_depth_described_maps_in_code(monkeypatch, tmp_path):
    assert "coverage" not in constants.QUESTIONS
    for choice, expected in (
        ("single_fact", 3),
        ("few_facts", 5),
        ("history", 10),
        ("survey", 0),
    ):
        recorded = []
        decide = make_decide(recorded=recorded, depth=choice)
        plan = prepare_plan(monkeypatch, tmp_path, decide, turn_id=f"s:{choice}")
        depth = recorded[0]["questions"]["depth"]
        assert list(depth["criteria"]) == ["single_fact", "few_facts", "history", "survey"]
        assert all(isinstance(desc, str) and desc for desc in depth["criteria"].values())
        assert plan["feed"]["max_results"] == expected
    recorded = []
    plan = prepare_plan(monkeypatch, tmp_path, make_decide(recorded=recorded), turn_id="s:results")
    plan["select_results"](
        [{"candidates": [{"id": "a", "text": "t"}], "error": None, "feed_hash": plan["feed"]["feed_hash"]}]
    )
    assert "coverage" not in recorded[1]["questions"]
    assert set(recorded[1]["questions"]) == {"memory_0"}


def test_discovery_question_described_drops_other_and_only_recurring_candidate(monkeypatch, tmp_path):
    for choice, expected_rows in (
        ("recurring_multi_step", 1),
        ("one_off_task", 0),
        ("already_covered", 0),
        ("nothing_evident", 0),
    ):
        recorded = []
        decide = make_decide(recorded=recorded, discovery=choice)
        prepare_plan(monkeypatch, tmp_path, decide, turn_id=f"s:{choice}")
        discovery = recorded[0]["questions"]["discovery"]
        assert list(discovery["criteria"]) == [
            "recurring_multi_step",
            "one_off_task",
            "already_covered",
            "nothing_evident",
        ]
        assert "other" not in discovery["criteria"]
        assert all(isinstance(desc, str) and desc for desc in discovery["criteria"].values())
        assert "`current_task`" in discovery["instructions"] and "`skills`" in discovery["instructions"]
        with sqlite3.connect(tmp_path / "state.db") as db:
            count = db.execute(
                "SELECT count(*) FROM jev_discovery_candidates WHERE turn_ref=?", (f"s:{choice}",)
            ).fetchone()[0]
        assert count == expected_rows


def test_unvalidated_registry_skips_filter_and_axis_questions(monkeypatch, tmp_path):
    recorded = []
    cfg = cfg_for(tag_filters_enabled=True)
    plan = prepare_plan(monkeypatch, tmp_path, make_decide(recorded=recorded), cfg=cfg)
    questions = recorded[0]["questions"]
    assert not any(key in questions for key in ("filter", "task", "target", "value"))
    assert "tag_options" not in recorded[0]["state"]
    assert plan["feed"]["tag_groups"] == [] and plan["feed"]["unfiltered_rescue"] is False
    metadata = json.loads(fetch_rows(tmp_path, "feed")[0][4])
    assert metadata["filter"]["requested"] is True and metadata["filter"]["active"] is False
    assert metadata["filter"]["disabled_reason"] == "unvalidated_registry"


def test_validated_filter_questions_and_semantics_are_coherent(monkeypatch, tmp_path):
    registry = {"version": "v1", "task": ["task:test"], "target": ["target:repo"], "value": []}
    recorded = []
    decide = make_decide(recorded=recorded, filter_noul=0.95, axes={"task": "task:test", "target": "none"})
    cfg = cfg_for(tag_filters_enabled=True, registry=registry)
    plan = prepare_plan(monkeypatch, tmp_path, decide, cfg=cfg, turn_id="s:filtered")
    questions = recorded[0]["questions"]
    assert "filter" in questions and "task" in questions and "target" in questions and "value" not in questions
    assert "tag_options" in recorded[0]["state"]
    assert list(questions["task"]["criteria"]) == ["task:test", "none"]
    assert all(isinstance(desc, str) and desc for desc in questions["task"]["criteria"].values())
    assert plan["feed"]["tag_groups"] == [{"tags": ["task:test"], "match": "any_strict"}]
    assert plan["feed"]["unfiltered_rescue"] is True

    recorded = []
    cfg = cfg_for(tag_filters_enabled=True, registry=registry)
    plan = prepare_plan(
        monkeypatch,
        tmp_path,
        make_decide(recorded=recorded, filter_noul=0.1, axes={"task": "task:test", "target": "none"}),
        cfg=cfg,
        turn_id="s:unfiltered",
    )
    assert plan["feed"]["tag_groups"] == [] and plan["feed"]["unfiltered_rescue"] is False

    recorded = []
    plan = prepare_plan(
        monkeypatch,
        tmp_path,
        make_decide(recorded=recorded),
        cfg=cfg_for(tag_filters_enabled=False, registry=registry),
        turn_id="s:disabled",
    )
    assert not any(key in recorded[0]["questions"] for key in ("filter", "task", "target", "value"))
    assert plan["feed"]["tag_groups"] == []
