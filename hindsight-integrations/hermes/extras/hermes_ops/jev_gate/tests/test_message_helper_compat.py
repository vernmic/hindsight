"""Regression: selector stays compatible with current core message helpers."""

import importlib.util
import sys
from copy import deepcopy
from pathlib import Path

plugin_root = Path(__file__).parents[1]
spec = importlib.util.spec_from_file_location(
    "jev_gate_compat_plugin", plugin_root / "__init__.py", submodule_search_locations=[str(plugin_root)]
)
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)
from jev_gate_compat_plugin import constants, selector


def test_recent_items_flatten_and_prepare_on_current_core(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    history = [
        {"role": "user", "content": [{"type": "text", "text": "First ask"}, {"type": "image", "url": "x"}]},
        {"role": "assistant", "content": [{"type": "text", "text": "Answer"}]},
        {"role": "user", "content": "Second ask"},
    ]
    items = selector.recent_items(history, "Second ask", 24000)
    assert [row["text"] for row in items] == ["First ask", "Answer", "Second ask"]
    calls = []

    def decide(state, questions, cfg, **kwargs):
        calls.append(questions)
        answers = {}
        for key, question in questions.items():
            if question["type"] == "noul":
                answers[key] = {"type": "noul", "noul": 0.95}
            else:
                selected = (
                    "few_facts"
                    if key == "depth"
                    else "already_covered"
                    if key == "discovery"
                    else next(iter(question["criteria"]))
                )
                answers[key] = {
                    "type": "choice",
                    "choice": selected,
                    "probabilities": {option: float(option == selected) for option in question["criteria"]},
                }
        return {"answers": answers}

    monkeypatch.setattr(selector.client, "decide", decide)
    cfg = deepcopy(constants.DEFAULTS)
    cfg["mode"] = "shadow"
    plan = selector.prepare(
        session_id="s",
        turn_id="s:t",
        user_message="Second ask",
        conversation_history=history,
        cfg=cfg,
        roster=[{"name": "debug", "trigger": "Use when debugging"}],
    )
    assert len(calls) == 1
    assert plan is not None and plan["apply"] is False
    assert plan["feed"]["query"].startswith("Second ask")
