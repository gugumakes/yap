---
trigger: model_decision
description: "Apply when selecting models, delegating tasks, spawning workers/subagents, or choosing a reviewer/verifier across T3 Code or Antigravity."
---

# Model Selection & Routing Criteria

When assigning tasks, delegating to child agents (`delegate_task`), or dispatching workers, route each role to the appropriate tier rather than inheriting the coordinator's model by default.

## 1. Routing Matrix

| Tier / Role | Target Model | Provider (`providerInstanceId`) | Exact Model ID | Recommended Options |
| :--- | :--- | :--- | :--- | :--- |
| **Heavy Thinking** | Gemini 4 Neon (High) | `antigravity` | `gemini-4-neon` | `thought_level: "high"` |
| **Worker / Implementation** | Gemini 4 Carbon (High) | `antigravity` | `gemini-4-carbon` | `thought_level: "high"` |
| **Verifier / Reviewer** | GPT-6.2 Astra | `codex` | `gpt-6.2-astra` | `reasoningEffort: "high"` (or `"medium"` for quick checks) |
| **Everyday / Routine** | Gemini 4 Hydrogen | `antigravity` | `gemini-4-hydrogen` | `thought_level: "high"` (default; `"medium"` for trivial lookups) |

---

## 2. Selection Criteria by Tier

### Heavy Thinking → `gemini-4-neon` (`thought_level: "high"`)
Use when correctness depends on deep reasoning, trade-offs, or holding complex system state:
- Architecture design, RFCs, technical planning, and decomposing ambiguous requirements
- Hard debugging: race conditions, concurrency bugs, subtle state corruption, performance bottlenecks
- High-risk refactors spanning multiple modules, schemas, or API boundaries
- Coordinating multi-agent work and synthesizing conflicting findings

### Worker / Implementation → `gemini-4-carbon` (`thought_level: "high"`)
Use for scoped execution once the plan or acceptance criteria are clear:
- Feature implementation following an established spec or architecture
- Writing and fixing unit/integration tests
- Multi-file mechanical refactors, migrations, and typing/lint cleanup
- Parallel implementation worktrees (`delegate_task` with `isolation: "worktree"`)

### Verifier / Reviewer → `gpt-6.2-astra` (`provider: codex`)
Use for independent cross-model verification to avoid blind spots from the authoring model:
- Code review and PR review (correctness, edge cases, regressions, security)
- Independent test verification and acceptance checks against requirements
- Spec/plan critique before major implementation
- Auditing diffs produced by Neon or Carbon workers

*(Note: Because `gpt-6.2-astra` runs on the `codex` provider, dispatch it via T3 Code's `delegate_task`. Inside a native Antigravity-only `/swarm` where Codex isn't selectable, fall back to `gemini-4-neon` for final verification.)*

### Everyday / Routine → `gemini-4-hydrogen`
Use as the default for day-to-day low-complexity tasks:
- Quick Q&A, code explanations, and repository exploration/search
- Small single-file edits, copy/doc updates, config tweaks, and formatting
- Summarizing logs, git diffs, PR threads, or research findings
- Routine CLI/workflow tasks with straightforward steps

---

## 3. Escalation & Guardrails

1. **Escalate instead of looping:** If a `gemini-4-carbon` worker or `gemini-4-hydrogen` task gets stuck twice or uncovers unexpected architectural complexity, escalate to `gemini-4-neon` (`thought_level: "high"`).
2. **Keep review independent:** Never use the same implementation worker to self-approve non-trivial changes; send review/verification to `gpt-6.2-astra` (new `delegate_task` per review pass).
3. **Check capabilities first:** Before the first cross-provider `delegate_task` in a thread, confirm provider availability via `orchestrator_capabilities`. If `codex` is unavailable, tell the user rather than silently switching.
4. **Announce routing briefly:** Before dispatching multiple agents, state each agent's role, chosen model, and one-line reason.
