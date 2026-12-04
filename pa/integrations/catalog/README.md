# Integration catalog

One `<name>.md` entry per integration package. An entry is the machine-readable
card `pa integration add|update|check` reads; the package itself lives in its
own git repository at a pinned commit.

## Entry format

```markdown
---
<the package manifest.yaml keys, verbatim>
repo: https://<host>/<path>       # where to clone from
ref: <full 40-hex commit id>      # the pin
---
<at most 20 lines of markdown: what it provides, how to install it,
where its instructions live>
```

The frontmatter equals the package's `manifest.yaml` plus `repo` and `ref`.
The file name (without `.md`) must equal the manifest `name`.

## Rules for a public entry

- `visibility: public` and `placement_tier` 1 or 2.
- `repo` is an https URL without credentials.
- `tos_review` records a completed terms-of-service review — a value starting
  with "pending" refuses the entry.
- No operator identifiers, no secret-shaped values, and `secrets:` lists
  secret NAMES only, never values.

An entry that breaks any rule is skipped and reported as a catalog problem, so
one bad file never blocks the rest of the catalog.

## Moving a pin

`ref` changes only by a pull request that edits the entry file. Nothing
follows a branch; `pa integration update` moves an installed package to the
entry's current pin.
