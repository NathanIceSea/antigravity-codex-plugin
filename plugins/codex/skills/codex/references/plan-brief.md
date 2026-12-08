# Blind Problem Brief Template (`codex_start(kind="plan")`)

Use this structure when writing `prompt` for a fresh `codex_start(kind="plan")` without a user `--prompt`.
The goal is a genuinely independent second plan that surfaces blind spots before side-by-side
comparison.

```markdown
### Goal
What the user wants to achieve and why it matters.

### Context & Key Files
Relevant modules, entry points, and absolute or repo-relative paths Codex should inspect.

### Hard Constraints
Non-negotiable requirements and the reasons behind them (compatibility, security, budgets, APIs).

### Soft Preferences
Nice-to-haves and areas where Codex has freedom to propose alternatives.

### Acceptance Criteria
How a finished solution will be verified (tests, performance targets, behavioral checks).

### Open Points
Decisions the user has not yet made.
```

## Blindness & Presentation Rules

- **Do NOT include** your own architecture or implementation plan, your preferred library or
  algorithm, rejected alternatives that steer toward your answer, or leading hints.
- Keep domain facts, exact file paths, and verbatim user constraints intact - blindness means
  withholding *your* solution, never stripping *problem* context.
- Present Codex's plan first, then compare trade-offs side by side without silently blending them.
