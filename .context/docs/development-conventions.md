---
type: doc
name: development-conventions
description: Normative conventions — quality gate, layer rules, documentation and readability, commits, branches, PRs, language
category: workflow
generated: 2026-11-01
status: filled
scaffoldVersion: "2.0.0"
---

# Development conventions

What is mandatory when changing this repository. Setup and step-by-step recipes are in
[development-workflow.md](development-workflow.md); this file holds only what must hold without
anything prompting it, written as commands.

## Quality gate

**Before every commit, run the gate, one command at a time** (the integration tests need
`docker compose up -d --wait` first):

```bash
npm run lint                # ESLint, --max-warnings 0, then the OpenAPI lint
npm run typecheck           # tsc --noEmit, strict
npm run check:architecture  # dependency-cruiser layer rules
npm run check:unused        # knip: unused files, exports, types, dependencies
npm run test:coverage       # unit + tooling + integration, 80% on all four metrics
npm run check:context       # agent surfaces are copies of .context/docs/README.md
```

These are exactly the CI jobs, one job per command, and every one of them is meant to be a required
check on `master`. A green local gate means a green CI.

- Run them **one at a time**. Each of `lint`, `typecheck` and `test:coverage` takes a few hundred MB
  to over a GB; running them in parallel on a small machine is how it runs out of memory.
- The `pre-commit` hook runs ESLint on the staged files only, and `commit-msg` runs commitlint. They
  are a fast first filter, not the gate: a change to a signature can break a file you did not stage.
- A rule is fixed in the code, never silenced. A targeted `eslint-disable-next-line <rule>` is
  allowed only with a comment on the same line saying why the rule does not apply there. No
  file-level or blanket disables.

## Layer rules

Enforced by `npm run check:architecture` (`.dependency-cruiser.cjs`). See
[architecture.md](architecture.md) for the reasoning.

- `src/domain/` imports **nothing** outside `src/domain/`: no other layer, no npm package, no Node
  built-in. A domain rule that needs I/O is not a domain rule.
- `src/application/` imports only `src/domain/`, its own folder and Node built-ins. It talks to the
  database through the interfaces in `ports.ts`.
- `src/http/` and `src/infrastructure/` never import each other. They meet in `src/server.ts`, the
  composition root, which is the only module that reads the environment (through `loadConfig`).
- No import cycles, type-only ones included. No module that nothing imports (entry points excepted).
- Business failures are `LedgerError` subclasses with a stable snake_case `code`. Adding one means
  adding its status and title to `PROBLEMS` in `src/http/problems.ts`, listing it in the problems of
  its routes in `src/http/openapi.ts`, and adding its row to the README's error table; an unmapped
  code is a 500.
- Every route follows [api-conventions.md](api-conventions.md); one that cannot records why in an
  ADR linked from its OpenAPI description.

## Invariants you must not break

- Money is integer minor units, always. Construct it with `Money.of` / `Money.positive`; never
  do arithmetic on raw numbers outside `Money`.
- Every change to a balance appends a ledger entry in the same transaction. The
  `account_discrepancies` view must stay empty; every integration test checks it.
- Every write takes its locks in the order **idempotency key, account, reservation**. A new
  operation that locks in another order can deadlock with the existing ones.
- Every write goes through `LedgerService.idempotent`, so the key, the effect and the stored outcome
  commit together.
- Schema changes are new files in `migrations/` (`NNN_description.sql`); an applied migration is
  never edited.

## Doc comments

A doc comment is written for the caller, who reads it in the editor without opening the file. It
says what the symbol does for them and what can go wrong; the code already says how.

Enforced by `eslint-plugin-jsdoc` in TypeScript mode and the local rules in `eslint-rules/`.

- **Every exported symbol has a doc comment**: classes, functions, public methods of exported
  classes, constructors with parameters, interfaces, type aliases and exported constants
  (`jsdoc/require-jsdoc`, without its fixer: an empty stub would pass).
- **The summary is one complete sentence**: a capital first letter and a full stop at the end
  (`jsdoc/require-description`, `jsdoc/require-description-complete-sentence`). A function's or a
  method's summary starts with a verb in the third person ("Holds `amount` of the available
  balance…", "Tells whether an `Accept` header admits…"); a type's or a constant's is a noun phrase
  ("The serializable form of a `LedgerError`…"). It does not repeat the name
  (`jsdoc/informative-docs`): `/** The account id. */` on `accountId` fails. The why goes in
  `@remarks`.
- `@param` and `@returns` only when they add something the type does not say. When present, they
  have a description, written as a sentence too (`@param ttlSeconds - The rejected value.`), and a
  function that documents one parameter documents all of them (`jsdoc/check-param-names`).
- `@throws {@link ErrorClass} When ...` for every error a caller must handle, its description a
  sentence like the others. A function with a `throw` statement and no `@throws` fails the lint
  (`jsdoc/require-throws`).
- An implementation of a port method may use `{@inheritDoc AccountRepository.lock}` instead of
  repeating it.
- Tag order: `@remarks`, `@typeParam`, `@param`, `@returns`, `@throws`, `@example`, `@see`,
  `@deprecated`. No blank line between tags of the same kind, exactly one between kinds, one after
  the summary (`jsdoc/sort-tags`, `local/jsdoc-tag-spacing`).
- Private and protected code needs no doc comment. When it carries a comment, the comment says why.
- Comments explain **why**, not what. No commented-out code
  (`sonarjs/no-commented-code`).
- **`TODO` and `FIXME` name their issue**: `TODO(#12): ...`
  (`local/todo-with-issue`; `sonarjs/todo-tag` and `sonarjs/fixme-tag` are off, since they reject
  the comment even with its issue).
  Deferred work without an issue is invisible to planning; larger gaps go to
  [tech-debt.md](tech-debt.md) with their number.

## Readability rules

Enforced by ESLint, at error level:

- Cognitive complexity at most **15** per function (`sonarjs/cognitive-complexity`); nesting at most
  **3** (`max-depth`); at most **4** parameters (`@typescript-eslint/max-params`) — beyond that, take
  an input object with a named interface, as `LedgerService` does.
- One statement per line. With more than one item, every parameter, argument, property, array
  element and type-literal member goes on its own line (`local/one-per-line`; the test DSL's
  `(name, callback)` is exempt). A condition with `&&` / `||` puts each clause on its own line, with
  the operator leading (`local/multiline-if-condition`). Control-block bodies are never inline
  (`local/block-multiline`, `curly: all`).
- Blank lines around multi-line blocks and statements, and before `return`, `throw` and control
  statements.
- No magic numbers in `src/`: name them (`HTTP_CREATED`, `DEFAULT_TTL_MINUTES`). Tests are exempt,
  because a literal amount is the readable form of a test case.
- No unused code: variables, imports, function arguments, private class members, dead stores,
  collections never read (`sonarjs`, `@typescript-eslint/no-unused-vars`,
  `@typescript-eslint/no-unused-private-class-members`), and no unused file, export, type or
  dependency across the project (`knip`). Remove it; do not export it "for later".
- No duplicated string literal three times or more in `src/` (`sonarjs/no-duplicate-string`): name it.

## Naming

- Intention-revealing names in the domain vocabulary of [glossary.md](glossary.md): `reserve`,
  `capture`, `release`, `hold`, `available`, `outcome`.
- No abbreviations except those in the glossary (`id`, `tx`, `db`, `ttl`, `http`, `url`, `sql`).
  `id-length` rejects one-letter names, including in callbacks (`(response) =>`, not `(r) =>`).
- Booleans read as predicates: `isDue`, `isBroken`, `isSweeping`, `replayed`.

## Language

Everything is in English: identifiers, comments, log messages, error messages, documentation,
commit messages, PR and issue text.

## Branches, commits and pull requests

- `master` is the default branch and is never pushed to directly. Branch prefixes: `feat/`, `fix/`,
  `docs/`, `refactor/`, `chore/`, `test/`, `ci/`.
- Commits follow **Conventional Commits** (`type(scope): description`), checked by commitlint in the
  `commit-msg` hook and, for every commit of a pull request, in CI.
- **The commit type is the version.** `feat` → minor; `fix`, `perf`, `refactor` → patch; a `!` after
  the type or a `BREAKING CHANGE:` footer → major; `docs`, `test`, `build`, `ci`, `chore`, `style` →
  no release. A `!` is a statement that a client integration breaks, not emphasis.
- Small pull requests, one concern each. The PR template asks for the what and why, the issue, the
  verification **as results** ("137/137 tests, coverage 96/92/97/96"), and the risks.
- Link the issue with an English closing keyword (`Closes #12`, `Fixes #12`); anything else does not
  link, silently.

## Issues, pull requests and the board

- **Work starts from an issue.** A change without one gets an issue first, opened from a template
  (`bug_report.yml` or `feature_request.yml`; blank issues are disabled). The issue says what is
  wrong or missing and how to tell it is done; for anything touching money, what a retry and a
  concurrent request must do.
- **One issue, one branch, one pull request.** The branch is named after the concern
  (`fix/late-capture`), or `agent/issue-N` when the delivery agent works the issue. The pull request
  fills in `.github/pull_request_template.md` and links its issue with `Closes #N`.
- **The board follows GitHub, not the other way round.** The `board` job of
  `.github/workflows/pipeline.yml` (the shared board sync of `NicollasFrazao/.github`, on when the
  repository variable `BOARD_SYNC_ENABLED` is `true`) moves the card when an issue or pull request is
  opened, reopened, labeled or marked ready for review. Do not move cards by hand to report
  progress: open the pull request, and the board follows.
- A pull request is merged only with every required check green and the review conversations
  resolved. A deferred finding becomes an issue, and a row in [tech-debt.md](tech-debt.md) if it is
  a known gap that stays open.

## Working in parallel

- Each concurrent task gets its **own branch and its own working tree** (`git worktree add`), so
  two tasks never share uncommitted files. Never stash to switch tasks: the stash stack is shared by
  every worktree of the repository.
- Two pull requests open at the same time must not touch the same files when that can be avoided.
  A new migration takes the next free `NNN`; if another open pull request already took it, the one
  merged second renumbers before merging.
- The integration suite drops and recreates `<database>_test` on every run, so **two integration
  runs against the same `DATABASE_URL` at the same time break each other**. Run them one after the
  other, or point each worktree at its own database.
- Rebase on `master` before asking for review, and run the gate again after the rebase.

## Delegating to agents

- An issue gets to the delivery agent by the `agent` label: the `agent` job of
  `.github/workflows/pipeline.yml` (on when `AGENT_ENABLED` is `true`) works it on `agent/issue-N`,
  runs the gate and opens the pull request. The issue is the whole brief: what to change, the
  acceptance criteria, and what is out of scope. An agent that cannot proceed without a decision
  stops and says what is missing instead of guessing.
- An agent follows this file like anyone else; the index it starts from is `.context/docs/README.md`
  (copied to `AGENTS.md`, `.claude/CLAUDE.md` and `.github/copilot-instructions.md`). Playbooks for
  the roles of this repository are in `.context/agents/`, procedures in `.context/skills/`.
- A subagent receives a self-contained task: the files involved, the rules that apply (link this
  file and [architecture.md](architecture.md) rather than paraphrasing them) and how its result is
  checked. Its output is reviewed like any other change before it is committed.
- An agent never pushes to `master`, never changes `.github/workflows/`, never touches `.env` files
  or keys, and never silences a lint rule to get the gate green.

## Documentation moves with the code

A change updates its documentation in the same pull request. Which document each kind of change
updates:

| Change | Update |
| --- | --- |
| New or changed endpoint, request or response shape | The zod schema and the operation in `src/http/openapi.ts`; `README.md` (API section); [data-flow.md](data-flow.md) if the path through the layers changes |
| New `LedgerError` code | `PROBLEMS` in `src/http/problems.ts`, the route's problems in `src/http/openapi.ts`, and the README's error table |
| New operation on `LedgerService` | [data-flow.md](data-flow.md); [architecture.md](architecture.md) if it takes locks |
| New migration, constraint or trigger | [architecture.md](architecture.md) ("Invariants"); a raw-SQL test in `invariants.test.ts` |
| Change to locks, lock order or the idempotency flow | [architecture.md](architecture.md) ("Concurrency"); a decision record if it reverses one |
| A decision that would be expensive to reverse | A new record in [adr/](adr/README.md), from [the template](adr/TEMPLATE.md) |
| New domain term or abbreviation | [glossary.md](glossary.md) |
| New npm script, hook, lint rule or CI job | [tooling.md](tooling.md); the gate above if it is a required check |
| New test helper or test layer | [testing-strategy.md](testing-strategy.md) |
| New configuration variable | [development-workflow.md](development-workflow.md) ("Setup") and `loadConfig` |
| A known gap left open on purpose | [tech-debt.md](tech-debt.md), with its issue number |
| Security-relevant behaviour | [security.md](security.md) |
| A new guide, agent playbook or skill | Its line in the index (`.context/docs/README.md`) and its folder's `README.md`, then `npm run export:context` |

## Context base

`.context/docs/` is the source. `AGENTS.md`, `.claude/CLAUDE.md` and
`.github/copilot-instructions.md` are copies of `.context/docs/README.md` written by
`npm run export:context`; edit the source and re-export. Never generate the surfaces with the
dotcontext `exportDocs`, `exportContext` or `reverseSync` tools: they write targets this repository
does not control and re-import generated files as sources.

- A **new file under `.context/`** (a guide, an agent playbook, a skill) gets its first version from
  the dotcontext MCP (`context` `init`/`fillSingle`, `skill` `scaffold`, `agent` tools), so its
  front matter matches the others; then it is rewritten for this repository and linked from the
  index. Nothing generic stays: a section that does not apply is removed, not left as a placeholder.
- **Decision records live in `.context/docs/adr/`**, one file per decision, numbered `NNNN-title.md`
  and started from [adr/TEMPLATE.md](adr/TEMPLATE.md). Add its row to [adr/README.md](adr/README.md).
- **dotcontext's local state is not versioned.** Only `.context/docs/`, `.context/agents/` and
  `.context/skills/` are; the harness config, caches, sessions, plans and archives
  (`.context/config.json`, `.context/config/`, `.context/plans/`, `.context/cache/`,
  `.context/runtime/`, `.context/**/archive/`) are ignored by the dotcontext block of `.gitignore`.
- When the code and the context base disagree, refresh the context base with the
  [context-refresh](../skills/context-refresh/SKILL.md) skill.
