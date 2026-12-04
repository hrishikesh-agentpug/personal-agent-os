# plans/

Plan records are private. Intents, plans, specs, briefs and reports live in each deployment's profile data repo, at `${PA_PROFILE_ROOT}/plans/<date>-<topic>[-briefs]/`.

A `plans/<name>` citation in code or docs is provenance, not required reading. The contract it points to is stated in `docs/`, in a `CONTRACTS.md`, or in the subsystem's `CLAUDE.md`.

To keep your own records, set a profile data repo (see `docs/CONFIGURATION.md`, section "Profile data repo"). In single mode the profile root is this checkout, so plans written here are git-ignored and never committed.

The convention's home is `docs/placement.md`.
