# Shaping Prompts for Codex (GPT-5 / GPT-6 Class Models)

Codex works best with a **specific, bounded, verifiable** request. Keep the prompt crisp without
stripping domain facts or leaking your own preferred implementation when independence matters.

## 1. Blind Problem Brief (`plan`)

Use this structure when invoking `codex_start(kind="plan")`:

```markdown
### Goal
What the user wants to achieve and why it matters.

### Context & Key Files
Relevant modules, entry points, and absolute or repo-relative paths Codex should inspect.

### Hard Constraints
Non-negotiable requirements and the reasons behind them (compatibility, security, budgets, APIs).

### Soft Preferences
Nice-to-haves and where Codex has freedom to propose alternatives.

### Acceptance Criteria
How a finished solution will be verified (tests, performance targets, behavioral checks).

### Open Points
Decisions the user has not yet made.
```

**Do NOT include:** your own architecture plan, your preferred library/algorithm, rejected options
that steer toward your answer, or leading hints.

## 2. Handoff Brief (`transfer`)

Use this structure when invoking `codex_start(kind="transfer")`:

```markdown
### Goal
What we are building/fixing and why.

### Current State
- Completed: ...
- In progress: ...
- Verified: exact commands run and observed outcomes.

### Decisions Made
Choices already locked in, why they were chosen, and alternatives explicitly rejected.

### Active Constraints & User Preferences
Rules that must keep holding after handoff.

### Next Steps & Open Questions
Immediate remaining tasks and unresolved trade-offs.

### Key Files & Commands
Paths and commands needed to pick up immediately.
```

## 3. Task Delegation (`rescue`) & Focused Reviews

- **State the end state and verification check**, not a micromanaged line-by-line recipe.
- **Forward exact error messages and reproduction commands verbatim** - never paraphrase stack traces.
- **Preserve scope constraints** ("do not change public exports", "no new dependencies").
- For **`adversarial-review`**, sharpen vague focus strings into concrete risk areas (e.g.
  "challenge retry idempotency and cancellation race conditions" instead of "check for bugs").
