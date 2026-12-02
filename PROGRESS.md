# HRVST build progress

Running log for the ship-ready build of [HRVST], the personal data exchange. Times are Europe/Moscow.

## Baseline (2 Dec 2026)

Branch `feat/hrvst-8h-claude-build`, descending from `main` with #44, #42, #43 and #3 merged.

- `npm run typecheck` — clean.
- `npm test` — 176/176 passing.
- `npm start` — boots on `PORT` (default 7340); `/healthz`, `/`, `/v1/market` all respond.
- Surveyed every open `origin/feat/*` and `origin/cursor/*` branch: all are *behind* the
  current HEAD (they show deletions against it), i.e. stale pre-merge stacks. No unmerged
  finished work to bring in; the current branch is the most complete.
- All `test/*.test.ts` files on disk are included in the `npm test` runner (no silently-unrun
  tests).

## Changes this session

### Startup token guard (security hardening)

`caller()` in `src/server.ts` treats an anonymous request as a full-privilege **service**
whenever `HRVST_API_TOKEN` is unset. That is convenient for local dev but means a production
deploy that forgets the token would silently expose the entire board — every contributor's
observations, identities and the ledger — to any anonymous caller. The README already states
the token "is required whenever the process is reachable by anyone else"; nothing enforced it.

- Added exported `startupTokenCheck(env)` and a `StartupCheck` result type.
- The server CLI now refuses to start (exit 1, clear message) when `HRVST_API_TOKEN` is
  unset, unless `HRVST_ALLOW_OPEN=1` (local-dev opt-in) is set, in which case it starts with
  a loud warning.
- `createHrvstServer(...)` is unchanged, so the whole test suite (which always passes an
  explicit token) and any embedding caller keep working.
- Documented `HRVST_API_TOKEN` and `HRVST_ALLOW_OPEN` in `.env.example`.
- New `test/startup.test.ts` (6 tests), including a real spawned-process check that the CLI
  exits non-zero and explains the refusal. Updated the geo CLI-boot test to pass a token.

Result: `npm test` 182/182 passing, typecheck clean.

### Money-conservation invariant (correctness)

Reviewed every credit path. The 2-party split (`license`, `acceptMission`) uses basis
points with `contributor = price - platform`, so no rounding leak. The multi-party splits
(`buySummary`, `buyCohort`) floor the equal share and credit the remainder to the platform,
so credits are conserved there too (`summary.packets === packets.length`, verified).

- Added `test/conservation.test.ts`: tops up a buyer, then runs a license sale, a mission
  (escrow → contributor + platform), a multi-party summary split, a refunded mission, and an
  account erase, asserting after each that the sum of all balances still equals the amount
  topped up — no credits created or destroyed. Also asserts the ledger deltas reconcile with
  live balances.

### Packaging (ship-ready)

No container packaging existed. The server runs TypeScript directly on Node's native type
stripping (no compile step), and has **no runtime npm dependencies** (verified: every import
is a `node:` builtin or relative).

- Added a generic `Dockerfile` (node:22.18-alpine, non-root `node` user, `npm ci --omit=dev`,
  `/healthz` HEALTHCHECK, `EXPOSE 7340`). No secrets or hosts baked in; `HRVST_API_TOKEN` is
  supplied at run time (and the startup guard enforces it).
- Added `.dockerignore` (excludes tests, docs, `.git`, env files; keeps `.env.example`).
- Committed `package-lock.json` for reproducible `npm ci` in CI and the image.

Result: `npm test` 183/183 passing, typecheck clean.
