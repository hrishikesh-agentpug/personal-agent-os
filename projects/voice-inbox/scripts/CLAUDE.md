# scripts/ harness gotchas

Gotchas for editing anything under `scripts/` — python worker scripts and .mjs harnesses (auto-loads on `scripts/` reads; parent: `projects/voice-inbox/CLAUDE.md`).

- **`ast.parse` does NOT catch python syntax errors — use `compile()` (2026-11-16)**: `'continue' not properly in loop` (and `break`/`return` outside functions) is raised at the byte-code stage, which `ast.parse` (AST-only) never reaches — the WP-12 `rename_topics.py` disarm committed a dead `if False:` block holding bare `continue`s that passed every `ast.parse` check while failing every import for a day. A python syntax gate is `compile(src, name, 'exec')`, or just import the module.
