# Pace — notes for anyone (human or agent) changing this app

Pace is a gentle task app for people with chronic illness, pain and ADHD whose energy
changes day to day. Plain ES modules, no build step, no npm. Data lives only in the
user's browser (localStorage mirrored to IndexedDB), so never risk losing or rewriting it.
User-facing copy is warm and shame-free.

## Owner's rules for weighting tasks (do not change without asking the owner)

1. **Parsing works like Goblin Tools.** A brain dump (typed or spoken, often unpunctuated)
   becomes a clean list of single, verb-first actions; reasons and feelings become the
   task's `why`, never their own task. Each task leaves parsing fully weighted: priority,
   energy type (body/mind/both) and effort (`capacity` low/med/high).
2. **Position follows energy.** Order on every screen comes from one function,
   `rankTasks` in `core-rank.js`, which adjusts priority by how well each task fits today's
   check-in (energy, pain, focus) and the user's main challenge. Tile size comes from
   priority: the biggest tile is what the user said most loudly.
3. **Avoidance adds weight.** Each time a task is avoided ("not today", skipping it in
   Sort, swiping an important task to "later") its weight goes up, in proportion to how
   often it has been avoided.
4. **Repeats are deduped and merged.** When a dump repeats a task that is already open
   (on Today, paused, or in Someday), it is merged into the existing task instead of
   creating a duplicate, and the merge adds weight to that task for importance. The same
   task said twice in one dump also becomes one task with extra weight.

## Owner decisions (confirmed)
- On a day the person checked in with high pain, low-effort health and self-care tasks
  (meds, rest) count as the kind choice and come first. Without a check-in, no exemption.
- "Really have to" counts as urgency, like "really need". Plain "have to", "must" and
  "need to" are speech filler and never raise priority.
- AI stays off by default (no proxy deployed, `PROXY_URL` empty) until the owner decides
  on cost. Do not deploy the proxy or set `PROXY_URL` without asking.

## Working rules
- Every screen that shows or counts today's tasks goes through `rankTasks` with a ctx from
  `buildRankCtx`. A "day" is the user's local day (`core-dates.js`), never a UTC date.
- Tests: `bash tests/run-all.sh` (Node unit tests + Playwright browser suites; Playwright and
  Chromium are preinstalled, no `npm install`). It must end with ALL TESTS PASSED.
- Bump `CACHE` in `sw.js` when shipping changed files to users.
