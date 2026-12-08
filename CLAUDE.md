# pa-framework

pa agent-orchestration CLI (`pa/`) + the voice-inbox PWA app (`projects/voice-inbox/`); the data repo is the separate `pa-work-data`. Topology source of truth: `docs/repo-topology.md`. Plan records live in `plans/`.

Sub-brains — read before touching the area:

- `pa/CLAUDE.md` before touching `pa/**`
- `projects/voice-inbox/CLAUDE.md` before touching `projects/voice-inbox/**`

Landing discipline: claim paths before editing (`pa claim`), commit by pathspec (`git commit -m "..." -- <paths>`), never push — the nightly cadence owns pushes.
