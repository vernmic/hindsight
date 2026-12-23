"""One frozen recent-session state; batched skill/feed questions then result selection."""

import hashlib
import json
import time
from collections import Counter
from datetime import datetime, timezone

from . import client, ledger
from .constants import POLICY_VERSION, QUESTION_SET_VERSION, QUESTIONS, THRESHOLD_STATUS, config

DEPTH_MAX_RESULTS = {"single_fact": 3, "few_facts": 5, "history": 10, "survey": 0}


def noul(text):
    return {"type": "noul", "instructions": text}


def choice(text, options):
    if isinstance(options, dict):
        criteria = dict(options)
    else:
        criteria = {}
        for option in options:
            if isinstance(option, (tuple, list)) and len(option) == 2:
                name, description = option
                criteria[name] = description
            else:
                criteria[option] = None
    if len(criteria) > 255:
        raise ValueError("Choice exceeds 255 options")
    return {"type": "choice", "instructions": text, "criteria": criteria}


def utcnow():
    return datetime.now(timezone.utc)


def _parse_utc(value):
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def age_info(row, now, *, hindsight_date=False):
    """UTC age; Hindsight date is its documented occurrence-or-mention projection."""
    raw = row.get("occurred_start")
    basis = "occurred_start"
    if raw in (None, ""):
        raw = row.get("mentioned_at")
        basis = "mentioned_at"
    if raw in (None, "") and hindsight_date:
        raw = row.get("date")
        basis = "hindsight.occurred_start_or_mentioned_at"
    if raw in (None, ""):
        return "unknown", "unknown"
    parsed = _parse_utc(raw)
    if parsed is None:
        return "unknown", basis + "_unparsed"
    if parsed > now:
        return "in the future", basis
    days = (now.astimezone(timezone.utc).date() - parsed.date()).days
    if days <= 0:
        return "Stored 0 days ago", basis
    if days == 1:
        return "Stored 1 day ago", basis
    return f"Stored {days} days ago", basis


def relative_age(row, now):
    return age_info(row, now)[0]


def recent_items(history, current_task, limit):
    from agent.conversation_compression import _is_real_user_message
    from agent.skill_commands import extract_user_instruction_from_skill_message
    from session_rules.turns import flatten_message_text

    items = []
    for row in history:
        if row.get("role") not in ("user", "assistant") or row.get("tool_calls"):
            continue
        text = flatten_message_text(row.get("content", ""))
        if row["role"] == "user":
            text = extract_user_instruction_from_skill_message(text) or ""
            candidate = {**row, "content": text}
            if not _is_real_user_message(candidate):
                continue
            # Persisted gateway attribution can wrap an automatic user-role notice.
            prefix, separator, body = text.partition("] ")
            if text.startswith("[") and separator and not _is_real_user_message({**candidate, "content": body}):
                continue
        if text:
            items.append({"role": row["role"], "text": text, "message_id": row.get("_row_id")})
    if not items or items[-1]["role"] != "user" or items[-1]["text"] != current_task:
        items.append({"role": "user", "text": current_task})
    remaining = limit
    clipped = []
    for row in reversed(items[-10:]):
        if remaining <= 0:
            break
        text = row["text"][:remaining]
        clipped.append({**row, "text": text, "truncated": len(text) < len(row["text"])})
        remaining -= len(text)
    return list(reversed(clipped))


def _skill_path_index():
    """Single-pass replica of skill_manager_tool._find_skill's resolution rule.

    _find_skill walks EVERY skill directory per call and parses each non-matching
    SKILL.md's frontmatter, so a roster of N skills costs ~N^2 YAML parses (the
    pre_memory_recall slowness root cause). Here the same directories are walked
    ONCE and each SKILL.md's frontmatter is parsed once, building:
    - by_dir_name: first directory whose name equals the query (whole-scan priority),
    - by_categorized: first directory whose local-root-relative POSIX path equals
      a query containing a separator (local root only, like the original),
    - display_claims: frontmatter display name -> distinct resolved SKILL.md paths,
      where two or more distinct claimants resolve to nothing (collision refusal).
    Directory-name matches keep priority over display names, exactly as upstream."""
    from contextlib import suppress

    from tools.skill_manager_tool import (
        _iter_skill_dirs,
        _read_frontmatter_name,
        _skills_dir,
    )

    try:
        from agent.skill_utils import get_all_skills_dirs
    except ImportError:  # live core layout fallback
        from tools.skill_manager_tool import get_all_skills_dirs

    try:
        local_root = _skills_dir().resolve()
    except OSError:
        local_root = None
    by_dir_name: dict = {}
    by_categorized: dict = {}
    display_claims: dict = {}
    for skills_dir in get_all_skills_dirs():
        if not skills_dir.exists():
            continue
        for skill_dir in _iter_skill_dirs(skills_dir):
            by_dir_name.setdefault(skill_dir.name, skill_dir)
            if local_root is not None:
                resolved = skill_dir.resolve()
                if resolved.is_relative_to(local_root):
                    by_categorized.setdefault(resolved.relative_to(local_root).as_posix(), skill_dir)
            display = _read_frontmatter_name(skill_dir / "SKILL.md")
            if isinstance(display, str):
                key = skill_dir / "SKILL.md"
                with suppress(Exception):
                    key = key.resolve()
                display_claims.setdefault(display, []).append((key, skill_dir))

    def resolve(name):
        if name in by_dir_name:
            return {"path": by_dir_name[name]}
        if local_root is not None and ("/" in name or "\\" in name) and name in by_categorized:
            return {"path": by_categorized[name]}
        claims = display_claims.get(name)
        if claims:
            distinct = {key: skill_dir for key, skill_dir in claims}
            if len(distinct) == 1:
                return {"path": next(iter(distinct.values()))}
        return None

    return resolve


def skill_roster():
    from tools import skill_ledger
    from tools.skills_tool import skills_list

    rows = json.loads(skills_list()).get("skills", [])
    counts = Counter(row.get("skill") for row in skill_ledger.list_entries())
    from tools import skill_usage

    usage = skill_usage.load_usage()
    resolve = _skill_path_index()

    def features(row):
        found = resolve(row["name"])
        path = found["path"] / "SKILL.md" if found else None
        record = usage.get(row["name"]) or {}
        return {
            "bytes": path.stat().st_size if path and path.is_file() else None,
            "use_count": record.get("use_count", 0),
            "view_count": record.get("view_count", 0),
            "last_used_at": record.get("last_used_at"),
        }

    return [
        {
            "name": r["name"],
            "trigger": r.get("description", ""),
            "category": r.get("category", ""),
            "ledger_writes": counts[r["name"]],
            **features(r),
        }
        for r in rows
    ]


def _text_hash(text):
    return hashlib.sha256(text.encode()).hexdigest()


def _trim_recent(recent):
    return [{"role": row["role"], "text": row["text"]} for row in recent]


def _trim_skills(roster):
    return [{"name": row["name"], "trigger": row.get("trigger", "")} for row in roster]


def _calibration_metadata(*, turn_id, session_id, turn_number, phase, questions, result, cfg, extra):
    result = result if isinstance(result, dict) else {}
    metadata = {
        "kind": "jev_calibration_v1",
        "turn": turn_id,
        "session_id": session_id,
        "turn_number": turn_number,
        "phase": phase,
        "policy_version": POLICY_VERSION,
        "question_set": {
            "version": QUESTION_SET_VERSION,
            "hash": ledger.question_hash(questions),
        },
        "models": {
            "requested": result.get("requested_model") or cfg["model"],
            "resolved": result.get("resolved_model"),
        },
        "thresholds": {
            "skill": cfg["skill_threshold"],
            "memory": cfg["memory_threshold"],
            "filter": cfg["filter_threshold"],
            "seed": {"value": cfg.get("seed_threshold"), "obsolete": True},
            "status": THRESHOLD_STATUS,
        },
        "budgets": {
            key: cfg[key]
            for key in (
                "judge_timeout_seconds",
                "turn_budget_seconds",
                "recall_timeout_seconds",
                "max_context_chars",
                "max_state_chars",
                "max_injection_chars",
                "max_memory_chars",
                "recall_max_tokens",
                "recall_budget",
            )
        },
    }
    metadata.update(extra)
    return metadata


def _error_result(exc):
    result = {"error": exc.disposition, "reason": str(exc)}
    if getattr(exc, "http_status", None) is not None:
        result["http_status"] = exc.http_status
    if getattr(exc, "error_type", None):
        result["error_type"] = exc.error_type
    return result


def prepare(
    *,
    session_id,
    conversation_history,
    user_message,
    turn_id="",
    parent_session_id="",
    platform="",
    turn_number=0,
    cfg=None,
    roster=None,
    **kwargs,
):
    from agent.memory_provider import is_trivial_prompt
    from agent.skill_commands import extract_user_instruction_from_skill_message
    from session_rules.turns import flatten_message_text

    cfg = cfg or config()
    current = extract_user_instruction_from_skill_message(flatten_message_text(user_message)) or ""
    if cfg["mode"] == "off" or parent_session_id or platform in ("cron", "heartbeat") or is_trivial_prompt(current):
        return None
    if not turn_id:
        import uuid

        turn_id = f"{session_id}:{uuid.uuid4().hex}"
    deadline = time.monotonic() + cfg["turn_budget_seconds"]
    turn_started = time.monotonic()
    stage = time.monotonic()
    recent = recent_items(conversation_history, current, cfg["max_context_chars"])
    recent_ms = round((time.monotonic() - stage) * 1000, 1)
    stage = time.monotonic()
    roster_rows = roster if roster is not None else skill_roster()
    roster_ms = round((time.monotonic() - stage) * 1000, 1)

    def feed_timings(judge_started):
        return {
            "recent_items": recent_ms,
            "roster": roster_ms,
            "judge_wait": round((time.monotonic() - judge_started) * 1000, 1),
            "total": round((time.monotonic() - turn_started) * 1000, 1),
        }

    trimmed_recent = _trim_recent(recent)
    trimmed_skills = _trim_skills(roster_rows)

    registry = cfg["registry"]
    validated_registry = registry.get("version") not in (None, "", "unvalidated")
    filter_requested = bool(cfg["tag_filters_enabled"])
    tag_options = {axis: list(registry.get(axis) or []) for axis in ("task", "target", "value")}
    filter_active = bool(filter_requested and validated_registry and any(tag_options.values()))

    feed_state = {
        "current_task": current,
        "recent_items": trimmed_recent,
        "skills": trimmed_skills,
    }
    if filter_active:
        feed_state["tag_options"] = tag_options

    questions = {}
    for i in range(len(roster_rows)):
        questions[f"skill_{i}"] = noul(QUESTIONS["skill"].format(index=i))

    seed_options = []
    for i, item in enumerate(recent):
        path = f"recent_items[{i}]"
        preview = " ".join(item["text"].split())[:200]
        description = f"{item['role']} message at `{path}`: {preview}"
        if len(" ".join(item["text"].split())) > 200:
            description += "..."
        seed_options.append((path, description))
    seed_options.append(("current_task", "Use only `current_task` as the retrieval query; no recent item is the seed."))
    questions["seed_forward"] = choice(QUESTIONS["seed"], dict(seed_options))
    questions["seed_reverse"] = choice(QUESTIONS["seed"], dict(reversed(seed_options)))
    questions["depth"] = choice(
        QUESTIONS["depth"],
        [
            ("single_fact", "One specific fact or record is enough to answer `current_task`."),
            ("few_facts", "A few related facts (about three to five) are needed."),
            ("history", "A longer sequence of past events or history (up to about ten records) is needed."),
            ("survey", "A broad survey is needed; do not cap records within the token budget."),
        ],
    )
    questions["discovery"] = choice(
        QUESTIONS["discovery"],
        [
            (
                "recurring_multi_step",
                "`current_task` describes a recurring multi-step procedure that no offered skill covers.",
            ),
            ("one_off_task", "`current_task` is a single one-off task, not a recurring procedure."),
            ("already_covered", "An offered skill in `skills` already covers the recurring procedure."),
            ("nothing_evident", "No recurring procedure is evident from `current_task` and `skills`."),
        ],
    )
    if filter_active:
        questions["filter"] = noul(QUESTIONS["filter"])
        for axis in ("task", "target", "value"):
            options = tag_options.get(axis) or []
            if not options:
                continue
            criteria = [(value, f"Tag value `{axis}:{value}` offered by the validated registry.") for value in options]
            criteria.append(("none", "No offered value is supported by the evidence for this axis."))
            questions[axis] = choice(QUESTIONS["axis"].format(axis=axis), criteria)

    judge_started = time.monotonic()
    try:
        result = client.decide(feed_state, questions, cfg, timeout=deadline - time.monotonic())
    except client.Unavailable as exc:
        error_result = {**_error_result(exc), "timings_ms": feed_timings(judge_started)}
        metadata = _calibration_metadata(
            turn_id=turn_id,
            session_id=session_id,
            turn_number=turn_number,
            phase="feed",
            questions=questions,
            result={},
            cfg=cfg,
            extra={
                "registry": registry,
                "filter": {
                    "requested": filter_requested,
                    "active": filter_active,
                    "disabled_reason": (
                        "unvalidated_registry"
                        if filter_requested and not validated_registry
                        else "not_enabled"
                        if not filter_requested
                        else None
                    ),
                },
                "roster": roster_rows,
                "recent_items": recent,
            },
        )
        ledger.record(
            session_id,
            turn_id,
            "feed",
            feed_state,
            questions,
            error_result,
            mode=cfg["mode"],
            outcome={"baseline": True, "threshold_status": THRESHOLD_STATUS},
            metadata=metadata,
        )
        return None
    result = {**result, "timings_ms": feed_timings(judge_started)}
    answers = result["answers"]
    ranked = sorted(
        ((answers[f"skill_{i}"]["noul"], skill) for i, skill in enumerate(roster_rows)),
        key=lambda row: (-row[0], row[1]["name"]),
    )
    selected = []
    chars = len("<skill-recommendations>\n\n</skill-recommendations>")
    for probability, skill in ranked:
        line = f"- {skill['name']}: {skill['trigger']}"
        if probability >= cfg["skill_threshold"] and chars + len(line) + 1 <= cfg["max_injection_chars"]:
            selected.append({"name": skill["name"], "probability": probability, "line": line})
            chars += len(line) + 1
    skill_context = (
        "<skill-recommendations>\n" + "\n".join(r["line"] for r in selected) + "\n</skill-recommendations>"
        if selected
        else ""
    )

    forward = answers["seed_forward"]["probabilities"]
    reverse = answers["seed_reverse"]["probabilities"]
    seed_names = [name for name, _ in seed_options]
    averaged = {name: (float(forward[name]) + float(reverse[name])) / 2.0 for name in seed_names}
    seed_choice = "current_task"
    best = float("-inf")
    for name in seed_names:
        value = averaged[name]
        if value > best or (value == best and name == "current_task"):
            best = value
            seed_choice = name
    if seed_choice == "current_task":
        seed_index = None
        query = current
    else:
        seed_index = int(seed_choice[len("recent_items[") : -1])
        seed = recent[seed_index]["text"]
        query = current if seed == current else current + "\n\nRelevant recent context:\n" + seed

    filtered = False
    groups = []
    if filter_active:
        if answers["filter"]["noul"] >= cfg["filter_threshold"]:
            for axis in ("task", "target", "value"):
                if axis in questions:
                    value = answers[axis]["choice"]
                    if value != "none":
                        groups.append({"tags": [value], "match": "any_strict"})
            filtered = bool(groups)
    feed = {
        "version": "struct_feed_v1",
        "query": query,
        "seed_index": seed_index,
        "seed_choice": seed_choice,
        "tag_groups": groups if filtered else [],
        "unfiltered_rescue": bool(filtered and groups),
        "max_results": DEPTH_MAX_RESULTS[answers["depth"]["choice"]],
        "budget": cfg["recall_budget"],
        "max_tokens": cfg["recall_max_tokens"],
        "timeout_seconds": cfg["recall_timeout_seconds"],
        "registry_version": cfg["registry"]["version"],
    }
    feed["feed_hash"] = hashlib.sha256(json.dumps(feed, sort_keys=True).encode()).hexdigest()
    outcome = {
        "skills": selected,
        "feed": feed,
        "discovery": answers["discovery"]["choice"],
        "skill_context": skill_context,
        "proposed_for_injection": cfg["mode"] == "enforced",
        "thresholds": {
            k: cfg[k] for k in ("skill_threshold", "seed_threshold", "filter_threshold", "memory_threshold")
        },
        "threshold_status": THRESHOLD_STATUS,
    }
    metadata = _calibration_metadata(
        turn_id=turn_id,
        session_id=session_id,
        turn_number=turn_number,
        phase="feed",
        questions=questions,
        result=result,
        cfg=cfg,
        extra={
            "registry": registry,
            "filter": {
                "requested": filter_requested,
                "active": filter_active,
                "applied": filtered,
                "groups": groups,
                "disabled_reason": (
                    "unvalidated_registry"
                    if filter_requested and not validated_registry
                    else "not_enabled"
                    if not filter_requested
                    else None
                ),
            },
            "roster": roster_rows,
            "recent_items": recent,
            "seed": {
                "choice": seed_choice,
                "index": seed_index,
                "averaged": averaged,
                "forward": forward,
                "reverse": reverse,
                "options": seed_names,
            },
        },
    )
    ledger.record(
        session_id, turn_id, "feed", feed_state, questions, result, mode=cfg["mode"], outcome=outcome, metadata=metadata
    )
    if answers["discovery"]["choice"] == "recurring_multi_step":
        ledger.discovery(session_id, turn_id, current, recent, answers["discovery"])

    def select_results(batches):
        candidates = []
        hindsight_dates = set()
        seen = set()
        for batch in batches:
            if batch.get("error"):
                continue
            if batch.get("feed_hash") and feed and batch["feed_hash"] != feed["feed_hash"]:
                batch["error"] = "stale_feed"
                continue
            for row in batch["candidates"]:
                if row["id"] not in seen:
                    candidates.append(row)
                    seen.add(row["id"])
                    if batch.get("provider") == "hindsight":
                        hindsight_dates.add(row["id"])
        providers = [
            {
                **{
                    key: batch[key]
                    for key in ("provider", "error", "feed_hash", "query_provenance", "query_errors")
                    if key in batch
                },
                "candidate_ids": [row["id"] for row in batch.get("candidates", [])],
            }
            for batch in batches
        ]
        now = utcnow()
        today = now.astimezone(timezone.utc).date().isoformat()
        age_rows = {row["id"]: age_info(row, now, hindsight_date=row["id"] in hindsight_dates) for row in candidates}
        state_candidates = [{"id": row["id"], "text": row["text"], "age": age_rows[row["id"]][0]} for row in candidates]
        candidate_state = {
            "current_task": current,
            "recent_items": trimmed_recent,
            "candidates": state_candidates,
            "today_utc": today,
        }
        result_questions = {f"memory_{i}": noul(QUESTIONS["memory"].format(index=i)) for i in range(len(candidates))}
        base_extra = {
            "feed": feed,
            "provider_results": providers,
            "today_utc": today,
            "now_utc": now.isoformat(),
        }
        if not candidates:
            metadata = _calibration_metadata(
                turn_id=turn_id,
                session_id=session_id,
                turn_number=turn_number,
                phase="results",
                questions=result_questions,
                result={},
                cfg=cfg,
                extra={**base_extra, "candidates": []},
            )
            ledger.record(
                session_id,
                turn_id,
                "results",
                candidate_state,
                {},
                {},
                mode=cfg["mode"],
                outcome={
                    "selected": [],
                    "proposed_text": "",
                    "proposed_for_injection": cfg["mode"] == "enforced",
                    "threshold": cfg["memory_threshold"],
                    "threshold_status": THRESHOLD_STATUS,
                    "injected_text": "",
                },
                metadata=metadata,
            )
            return ""
        try:
            judged = client.decide(candidate_state, result_questions, cfg, timeout=deadline - time.monotonic())
        except client.Unavailable as exc:
            metadata = _calibration_metadata(
                turn_id=turn_id,
                session_id=session_id,
                turn_number=turn_number,
                phase="results",
                questions=result_questions,
                result={},
                cfg=cfg,
                extra={
                    **base_extra,
                    "candidates": [
                        {
                            "id": row["id"],
                            "text_hash": _text_hash(row["text"]),
                            "age": age_rows[row["id"]][0],
                            "age_basis": age_rows[row["id"]][1],
                            "occurred_start": row.get("occurred_start"),
                            "mentioned_at": row.get("mentioned_at"),
                            "date": row.get("date"),
                            "disposition": "not_judged",
                        }
                        for row in candidates
                    ],
                },
            )
            ledger.record(
                session_id,
                turn_id,
                "results",
                candidate_state,
                result_questions,
                _error_result(exc),
                mode=cfg["mode"],
                outcome={
                    "selected": [],
                    "proposed_text": "",
                    "proposed_for_injection": cfg["mode"] == "enforced",
                    "threshold": cfg["memory_threshold"],
                    "threshold_status": THRESHOLD_STATUS,
                    "injected_text": "",
                },
                metadata=metadata,
            )
            return ""
        ranked_memories = sorted(
            ((judged["answers"][f"memory_{i}"]["noul"], r) for i, r in enumerate(candidates)), key=lambda r: -r[0]
        )
        lines = []
        dispositions = []
        disposition_by_id = {}
        selected_text = {}
        for probability, row in ranked_memories:
            line = (
                "["
                + row["id"]
                + "|"
                + ",".join(row.get("tags") or [])
                + "|"
                + str(row.get("date") or "")
                + "] "
                + row["text"]
            )
            text_key = " ".join(row["text"].split())
            reason = "below_threshold" if probability < cfg["memory_threshold"] else "selected"
            duplicate_of = selected_text.get(text_key)
            if reason == "selected" and duplicate_of:
                reason = "duplicate_text"
            if reason == "selected" and sum(map(len, lines)) + len(line) > cfg["max_memory_chars"]:
                reason = "over_budget"
            if reason == "selected":
                lines.append(line)
                selected_text[text_key] = row["id"]
            disposition = {
                "id": row["id"],
                "probability": probability,
                "disposition": reason,
                **({"duplicate_of": duplicate_of} if reason == "duplicate_text" else {}),
            }
            dispositions.append(disposition)
            disposition_by_id[row["id"]] = (probability, reason, duplicate_of)
        candidate_evidence = []
        for row in candidates:
            probability, reason, duplicate_of = disposition_by_id[row["id"]]
            evidence = {
                "id": row["id"],
                "text_hash": _text_hash(row["text"]),
                "score": probability,
                "age": age_rows[row["id"]][0],
                "age_basis": age_rows[row["id"]][1],
                "disposition": reason,
                "occurred_start": row.get("occurred_start"),
                "mentioned_at": row.get("mentioned_at"),
                "date": row.get("date"),
                "tags": row.get("tags") or [],
                "scores": row.get("scores"),
                "bank": row.get("bank"),
                "query_path": row.get("query_path"),
            }
            if duplicate_of:
                evidence["duplicate_of"] = duplicate_of
            candidate_evidence.append(evidence)
        text = "\n".join(lines)
        metadata = _calibration_metadata(
            turn_id=turn_id,
            session_id=session_id,
            turn_number=turn_number,
            phase="results",
            questions=result_questions,
            result=judged,
            cfg=cfg,
            extra={**base_extra, "candidates": candidate_evidence},
        )
        ledger.record(
            session_id,
            turn_id,
            "results",
            candidate_state,
            result_questions,
            judged,
            mode=cfg["mode"],
            outcome={
                "selected": dispositions,
                "proposed_text": text,
                "proposed_for_injection": cfg["mode"] == "enforced",
                "threshold": cfg["memory_threshold"],
                "threshold_status": THRESHOLD_STATUS,
            },
            metadata=metadata,
        )
        return text

    return {
        "apply": cfg["mode"] == "enforced",
        "feed": feed,
        "context": skill_context,
        "recall_timeout_seconds": cfg["recall_timeout_seconds"],
        "recall_deadline": deadline - cfg["judge_timeout_seconds"],
        "select_results": select_results,
    }
