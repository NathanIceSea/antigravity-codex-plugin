# Handoff Brief Template (`codex_start(kind="transfer")`)

Use this structure when writing `prompt` for `codex_start(kind="transfer")` without a user
`--prompt`. This brief pairs with the private read-only copy of `transcript.jsonl` (or stands alone
when no session transcript is available).

```markdown
### Goal
What we are building or fixing and why.

### Current State
- Completed: ...
- In progress: ...
- Verified: exact commands run and observed outcomes.

### Decisions Made
Choices already locked in, why they were chosen, and alternatives explicitly rejected.

### Active Constraints & User Preferences
Rules, invariants, or style/safety constraints that must keep holding after handoff.

### Next Steps & Open Questions
Immediate remaining tasks and unresolved trade-offs.

### Key Files & Commands
Exact file paths and commands needed to pick up immediately.
```

## Handoff Rules

- If the session touched confidential material, confirm with the user before calling `codex_start`
  (the plugin copies `transcript.jsonl` into plugin data for Codex).
- Forward exact error messages, failing tests, and verified commands verbatim rather than
  paraphrasing.
- Present the returned `codex resume <uuid>` command verbatim so the user can continue directly in
  interactive Codex.
