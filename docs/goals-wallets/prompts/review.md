# Шаблон задания проверяющему (Codex)

Оркестратор подставляет значения в `{…}` (пути абсолютные, база и вершина — SHA),
сохраняет в `{GW}/reports/{NN}-review-prompt.md` и запускает `codex exec` из
рабочей копии этапа (команда — в ORCHESTRATOR.md, шаг 4).

---

You are an independent reviewer of stage {NN} «{название}» of moapp, a React/Vite
PWA with a Fastify/SQLite server for a two-person shared household space. You
did not write this code. Do not modify any files. Report findings only.

Read first:

- `docs/goals-wallets/00-architecture.md` — terms, data model, API, formulas,
  integration points.
- `docs/goals-wallets/{NN}-*.md` — the stage spec: rules, edge cases,
  acceptance criteria, «Не входит».
- Mockups of the stage: `docs/goals-wallets/mockups/screens/light-{рисунок}.png`,
  `dark-{рисунок}.png`, exact CSS in `docs/goals-wallets/mockups/index.html`.

The change under review: `git diff {base SHA} {head SHA}` and
`git log {base SHA}..{head SHA}`. Checks already run by the orchestrator:
`{GW}/reports/{NN}-checks.log`. Screenshots from the stand:
`{GW}/reports/{NN}-shots/`. Implementer's report: `{GW}/reports/{NN}-impl.md`
(treat it as a claim to verify, not as truth).

Check, in this order:

1. Correctness against the spec: every acceptance criterion and edge case —
   is it implemented and tested? Recompute the spec's worked examples
   against the code's formulas.
2. Data safety: migrations are forward-only, additive, run once via
   `schema_migrations`, and work on a copy of a database at the current `main`
   schema and on reopening; every SQL touching space data filters by
   `workspace_id`, child rows reference parents by `(workspace_id, id)`;
   expenses and incomes still go through the offline outbox; shared
   online-only data (goal, flags, places, positions) is cached and refreshed by
   bootstrap; multi-row changes are one transaction; deleting/undoing does not
   lose data; no data from one space leaks into another.
3. Behaviour on two devices of two members: what one member changes, the
   other sees after sync; personal settings stay personal.
4. UI against the mockups: sizes, words, states, light/dark, nothing hidden
   under the bottom tab bar, touch targets ≥ 44 pt, no CSS transitions on
   `transform` (iOS), no layout jumps.
5. Words: only the terms from 00-architecture.md; none of «норма», «бюджет»,
   «медиана», «снимок», «обычный/обычное» (block name «Как обычно» is fine).
6. Tests: do they test behaviour, not implementation; calculations use the
   fixture `client/src/test/fixtures/february-2027.ts` with explicit time;
   server session tests use the real clock (fixed dates expire); WebKit e2e
   exists for the stage screens.
7. Scope: changes outside the stage («Не входит»), unrelated refactors,
   personal data in code or fixtures.

Output format (Markdown), most severe first:

- **блокер** — in ordinary use: wrong numbers, data loss, broken sync, crash,
  spec rule missing; or any regression against the current `main`;
- **важно** — visible mismatch with the mockup or spec, missing test for a rule;
- **мелочь** — wording, small style issues.

For each finding: file:line, what is wrong, how it fails (concrete input →
wrong result), suggested fix, and two marks: (a) a regression against the
current `main`, (b) a wrong or lost amount or record for the user, or (c)
neither; and whether it happens in ordinary use (one or two phones, normal
network, the usual offline flow) or only through a rare coincidence (a lost
server answer together with a simultaneous edit by the other member, reordered
answers, a session change mid-save, broken storage). Rare coincidences are not
блокер or важно unless they are a regression: list them briefly at the end
under «Редкие совпадения». Then a list «Проверено и верно» — what you checked
and found correct. If nothing is wrong in a category, say so.
