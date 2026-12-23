"""A chunk that says nothing worth keeping stays empty, whatever its neighbour says.

Real-LLM half of test_chunk_context_guard.py, with a status update the guard must not suppress.
"""

import dataclasses

import pytest

from hindsight_api import LLMConfig
from hindsight_api.config import _get_raw_config
from hindsight_api.engine.retain.fact_extraction import extract_facts_from_text

pytestmark = pytest.mark.hs_llm_core


async def _facts(text: str, before: str, mode: str) -> list[str]:
    config = dataclasses.replace(
        _get_raw_config(),
        retain_chunk_context_tokens=300,
        retain_chunk_context_guard=True,
        retain_extraction_mode=mode,
        retain_custom_instructions=(
            "Extract only useful source-supported assertions. Acknowledgements and disposable "
            "completion or report notices yield no facts."
        ),
    )
    facts, _, _ = await extract_facts_from_text(
        text=text, event_date=None, llm_config=LLMConfig.from_env(), config=config, context_before=before
    )
    return [f.fact for f in facts]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["concise", "custom"])
async def test_an_acknowledgement_keeps_no_fact_of_its_own_or_its_neighbours(mode):
    facts = await _facts(
        "Thanks. I wrote the report to /tmp/result.txt.",
        "The Nimbus Analysis skill supports parcel quote comparisons.",
        mode,
    )
    assert not facts, facts


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["concise", "custom"])
async def test_a_status_stated_through_a_reference_is_kept_with_its_subject(mode):
    facts = await _facts(
        "That option remains deferred because it increases database lock contention during nightly maintenance.",
        "The CargoLab proposal was to perform nightly catalog pruning in a single transaction.",
        mode,
    )
    text = " ".join(facts).lower()
    assert "cargolab" in text and "deferred" in text and "lock contention" in text, facts
