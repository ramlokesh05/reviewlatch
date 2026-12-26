"""
檔案用途：跨專案通用的 Antigravity `run_workflow` PR 獨立審查與自動修正編排腳本（讀取各專案 reviewlatch.json 與共用 reviewlatch CLI）。
所在層：integrations/antigravity-plugin/workflows；不綁定任何單一專案分支名稱或領域詞彙。
主要關聯：skills/agy-pr-review-loop/SKILL.md、src/cli.ts、src/review-loop.ts。
"""

import json
import os
import re
import tempfile

ALLOWED_MODELS = {"inherit", "pro", "flash", "flash_lite"}
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
MAX_CAP_ROUNDS = 3


def require_model(name: str, default: str) -> str:
    value = args.get(name, default)
    if not isinstance(value, str) or value not in ALLOWED_MODELS:
        raise ValueError(f"{name} must be one of {sorted(ALLOWED_MODELS)}, got {value!r}")
    return value


def require_positive_int(value, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{name} must be a positive integer, got {value!r}")
    return value


issue_number = args.get("issue_number")
pr_number = args.get("pr_number")
if issue_number is None and pr_number is None:
    raise ValueError("At least one of args['issue_number'] or args['pr_number'] is required.")
if issue_number is not None:
    issue_number = require_positive_int(issue_number, "issue_number")
if pr_number is not None:
    pr_number = require_positive_int(pr_number, "pr_number")

worktree_path = args.get("worktree_path")
if not isinstance(worktree_path, str) or not os.path.isabs(worktree_path):
    raise ValueError("args['worktree_path'] must be an absolute path to an isolated branch or worktree.")
worktree_path = os.path.normpath(worktree_path)

repo_slug = args.get("repo_slug", "").strip()
if not repo_slug or "/" not in repo_slug:
    raise ValueError("args['repo_slug'] must be 'OWNER/REPO'.")

reviewlatch_config = args.get("reviewlatch_config", "reviewlatch.json").strip()
reviewlatch_cli = args.get("reviewlatch_cli", "vendor/reviewlatch/src/cli.ts").strip()

# 若未明確傳入 base_ref，嘗試從工作區的 reviewlatch.json 讀取 baseBranches[0]，否則退回 main。
default_base = "main"
cfg_path = os.path.join(worktree_path, reviewlatch_config)
if os.path.isfile(cfg_path):
    try:
        with open(cfg_path, "r", encoding="utf-8") as fp:
            cfg = json.load(fp)
            if isinstance(cfg.get("baseBranches"), list) and cfg["baseBranches"]:
                default_base = str(cfg["baseBranches"][0])
    except Exception:
        pass

base_ref = str(args.get("base_ref") or default_base).strip()
if not base_ref:
    raise ValueError("args['base_ref'] must be a non-empty string.")

implementer_model = require_model("implementer_model", "inherit")
reviewer_model = require_model("reviewer_model", "pro")
escalated_fixer_model = require_model("escalated_fixer_model", "pro")

max_rounds = min(MAX_CAP_ROUNDS, require_positive_int(args.get("max_rounds", MAX_CAP_ROUNDS), "max_rounds"))
max_tokens = require_positive_int(args.get("max_tokens", 600_000), "max_tokens")
max_seconds = require_positive_int(args.get("max_seconds", 1800), "max_seconds")
skip_implement = bool(args.get("skip_implement", False))


PREPARE_SCHEMA = {
    "type": "object",
    "required": ["pr_number", "pr_url", "branch", "head_sha", "merge_base_sha", "high_risk", "summary"],
    "properties": {
        "pr_number": {"type": "integer", "minimum": 1},
        "pr_url": {"type": "string"},
        "branch": {"type": "string"},
        "head_sha": {"type": "string"},
        "merge_base_sha": {"type": "string"},
        "high_risk": {"type": "boolean"},
        "summary": {"type": "string"},
    },
}

REVIEW_SCHEMA = {
    "type": "object",
    "required": [
        "reviewed_head_sha",
        "p0_count",
        "p1_count",
        "blocking_count",
        "summary_url",
        "posted_thread_count",
        "failed_thread_count",
        "summary",
    ],
    "properties": {
        "reviewed_head_sha": {"type": "string"},
        "p0_count": {"type": "integer", "minimum": 0},
        "p1_count": {"type": "integer", "minimum": 0},
        "blocking_count": {"type": "integer", "minimum": 0},
        "summary_url": {"type": "string"},
        "posted_thread_count": {"type": "integer", "minimum": 0},
        "failed_thread_count": {"type": "integer", "minimum": 0},
        "summary": {"type": "string"},
    },
}

FIX_SCHEMA = {
    "type": "object",
    "required": ["new_head_sha", "tests_passed", "resolved_thread_count", "disputed_count", "notes"],
    "properties": {
        "new_head_sha": {"type": "string"},
        "tests_passed": {"type": "boolean"},
        "resolved_thread_count": {"type": "integer", "minimum": 0},
        "disputed_count": {"type": "integer", "minimum": 0},
        "notes": {"type": "string"},
    },
}

DELIVERY_SCHEMA = {
    "type": "object",
    "required": ["pr_number", "head_sha", "ready_to_merge", "blockers", "notes"],
    "properties": {
        "pr_number": {"type": "integer", "minimum": 1},
        "head_sha": {"type": "string"},
        "ready_to_merge": {"type": "boolean"},
        "blockers": {"type": "array", "items": {"type": "string"}},
        "notes": {"type": "string"},
    },
}


async def run_loop(scope):
    phase("Preflight & Implement")
    if skip_implement:
        if pr_number is None:
            raise ValueError("skip_implement=True requires args['pr_number'].")
        prep_prompt = f"""Inspect existing PR #{pr_number} in {worktree_path} ({repo_slug}).
1. Read AGENTS.md and {reviewlatch_config}.
2. Verify git branch, `git fetch origin {base_ref}`, current HEAD 40-char SHA, and `git merge-base origin/{base_ref} HEAD`.
3. Determine `high_risk` according to the repository's AGENTS.md rules.
4. Do NOT edit files, do NOT push, and do NOT merge. Return JSON via finish."""
    else:
        target_parts = []
        if issue_number is not None:
            target_parts.append(f"Issue #{issue_number} (inspect via `gh issue view {issue_number} --repo {repo_slug}`)")
        if pr_number is not None:
            target_parts.append(f"existing PR #{pr_number} (inspect via `gh pr view {pr_number} --repo {repo_slug}`)")
        target_desc = " and ".join(target_parts)
        prep_prompt = f"""Implement {target_desc} and open/update a non-Draft PR in {worktree_path} ({repo_slug}).
1. Fetch and read {target_desc}, AGENTS.md, TECHNICAL.md index, and {reviewlatch_config} first.
2. Work ONLY inside {worktree_path} on a feature/fix/chore branch based on origin/{base_ref}.
3. Run the repository's standard tests/typecheck/lint checks.
4. Commit cleanly, push ONCE to origin, and open/update a non-Draft PR targeting `{base_ref}`.
5. Record exact 40-char `head_sha`, `merge_base_sha` (`git merge-base origin/{base_ref} HEAD`), and `high_risk`. Do NOT merge."""

    prep = await agent(
        prep_prompt,
        schema=PREPARE_SCHEMA,
        role="Implementer" if not skip_implement else "PR Preflight",
        workspace="inherit",
        model=implementer_model,
    )

    active_pr = prep["pr_number"]
    pr_url = prep["pr_url"]
    head_sha = prep["head_sha"].strip()
    merge_base_sha = prep["merge_base_sha"].strip()
    high_risk = prep["high_risk"]
    if not SHA_RE.match(head_sha) or not SHA_RE.match(merge_base_sha):
        raise RuntimeError(f"Invalid SHA from prep: head={head_sha!r}, merge_base={merge_base_sha!r}")

    final_status = "unknown"
    previous_comment_url = None
    rounds_completed = 0

    # 為每次 workflow 執行配置獨立暫存目錄，避免同機平行審查不同 repo 的同名 PR 互蓋 payload 檔。
    payload_dir = tempfile.mkdtemp(prefix="agy-review-loop-")

    for round_idx in range(1, max_rounds + 1):
        phase(f"Round {round_idx}: Independent Review")
        prev_line = f'  "previousCommentUrl": "{previous_comment_url}",' if previous_comment_url else ""
        payload_path = os.path.join(payload_dir, f"agy-review-pr{active_pr}-r{round_idx}.json")
        review_prompt = f"""Independent clean-context PR review (Round {round_idx}/{max_rounds}) for PR #{active_pr} ({repo_slug}).
You have NO prior implementation context. Act as an adversarial read-only reviewer in {worktree_path}.
1. Read AGENTS.md and {reviewlatch_config}.
2. Verify `git -C {worktree_path} rev-parse HEAD` equals `{head_sha}`.
3. Inspect `git -C {worktree_path} diff {merge_base_sha}..{head_sha}` and changed files completely.
4. Classify findings strictly as P0/P1/impactClass (blocking) vs non-impact P2/P3 (non-blocking).
5. Never include "@codex" anywhere in any field.
6. Write payload JSON to `{payload_path}` matching ReviewRoundPayload schema ({prev_line} highRiskNotice={json.dumps(high_risk)}) and post via:
   `cd {worktree_path} && bun --no-env-file {reviewlatch_cli} review-post --input {payload_path} --repo {repo_slug} --execute --json`
   Do NOT modify repo files, resolve threads, or merge. Return JSON via finish."""

        rev = await agent(
            review_prompt,
            schema=REVIEW_SCHEMA,
            role=f"Reviewer R{round_idx}",
            workspace="inherit",
            model=reviewer_model,
        )
        rounds_completed = round_idx

        if rev["reviewed_head_sha"].strip() != head_sha or rev["failed_thread_count"] > 0:
            final_status = "needs_owner_decision"
            break

        previous_comment_url = rev["summary_url"] or previous_comment_url
        if rev["blocking_count"] == 0 and rev["p0_count"] == 0 and rev["p1_count"] == 0:
            final_status = "clean"
            break
        if round_idx >= max_rounds:
            final_status = "stop_loss_reached"
            break

        phase(f"Round {round_idx}: Verify & Auto-Fix")
        fixer_model = escalated_fixer_model if round_idx >= 2 else implementer_model
        fix_prompt = f"""Verify and fix blocking review findings on PR #{active_pr} ({repo_slug}) in {worktree_path}.
1. Read unresolved threads: `cd {worktree_path} && bun --no-env-file {reviewlatch_cli} threads {active_pr} --repo {repo_slug} --config {reviewlatch_config} --json`
2. Validate each finding against code and tests. Fix verified blockers, run repository checks, commit, and push ONCE.
3. Resolve and reply to verified threads using:
   `bun --no-env-file {reviewlatch_cli} threads {active_pr} --repo {repo_slug} --resolve <IDS> --reply "Fixed in <short-sha>: ..." --execute --json`
4. Do NOT merge. Return JSON via finish."""

        fix = await agent(
            fix_prompt,
            schema=FIX_SCHEMA,
            role=f"Fixer R{round_idx}",
            workspace="inherit",
            model=fixer_model,
        )
        new_sha = fix["new_head_sha"].strip()
        if not SHA_RE.match(new_sha) or new_sha == head_sha or fix["disputed_count"] > 0 or not fix["tests_passed"]:
            final_status = "needs_owner_decision"
            break
        head_sha = new_sha

    phase("Check Delivery Readiness")
    delivery = await agent(
        f"""Inspect delivery readiness for PR #{active_pr} ({repo_slug}) at head `{head_sha}` in {worktree_path}.
Run `cd {worktree_path} && bun --no-env-file {reviewlatch_cli} status {active_pr} --repo {repo_slug} --config {reviewlatch_config} --json` and `gh pr checks {active_pr}`.
Do NOT merge unless repository rules and user authorization allow it. Return JSON via finish.""",
        schema=DELIVERY_SCHEMA,
        role="Delivery Inspector",
        workspace="inherit",
        model="flash",
    )

    return {
        "pr_number": active_pr,
        "pr_url": pr_url,
        "head_sha": head_sha,
        "final_status": final_status,
        "rounds_completed": rounds_completed,
        "delivery": delivery,
    }


result = await with_budget(run_loop, max_tokens=max_tokens, max_seconds=max_seconds)
return result
