---
type: skill
name: Context Refresh
description: Bring the context base back in line with the code and re-export the agent surfaces. Use when a change made a guide, playbook or skill out of date, or when check:context fails
skillSlug: context-refresh
phases: [E, V, C]
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Context refresh

The context base is `.context/docs/`, `.context/agents/` and `.context/skills/`. The agent surfaces
(`AGENTS.md`, `.claude/CLAUDE.md`, `.github/copilot-instructions.md`) are byte-for-byte copies of
`.context/docs/README.md` and are never edited by hand.

1. **Find what drifted.** Compare the change with the table in
   [development-conventions.md](../../docs/development-conventions.md#documentation-moves-with-the-code):
   each kind of change names the document it updates. Check the facts the guides state against the
   code, not against memory: npm scripts in `package.json`, layer rules in `.dependency-cruiser.cjs`,
   error codes in `STATUS_BY_CODE` (`src/http/app.ts`), test helpers in
   `test/integration/helpers.ts`, migrations in `migrations/`, CI jobs in `.github/workflows/ci.yml`.
2. **Edit the source, never a copy.** Fix the guide, playbook or skill in `.context/`. Keep every
   project-specific line that is still true; remove what is no longer true rather than marking it.
   No scaffold placeholder or unfilled marker stays behind.
3. **A new file** under `.context/` starts from the dotcontext MCP (`skill` `scaffold`, `context`
   `fillSingle`) so its front matter matches the others, is then rewritten for this repository, and
   gets its line in the index (`.context/docs/README.md`) and in its folder's `README.md`. A new
   decision record starts from [adr/TEMPLATE.md](../../docs/adr/TEMPLATE.md).
4. **Never** use the dotcontext `exportDocs`, `exportContext` or `reverseSync` tools, and never
   `apply.mjs --force` from the template: they overwrite curated files or write targets this
   repository does not control.
5. **Re-export and check** the surfaces:

   ```bash
   npm run export:context   # copies .context/docs/README.md over the three surfaces
   npm run check:context    # the CI job: fails on the first surface that drifted
   ```

6. **Check the links.** Every relative link in `.context/` must resolve to a file in the
   repository; the index uses repository-absolute links (`/.context/docs/...`) because it is copied
   to other folders.
7. Run the full gate of
   [development-conventions.md](../../docs/development-conventions.md#quality-gate) and commit as
   `docs(context): ...` (no release).
