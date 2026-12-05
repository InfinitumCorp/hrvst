# Vendored: infinitum-crypto (inf512-v1 reference implementation)

- Upstream repo: `InfinitumCorp/infinitum-crypto`, branch `feat/inf512-v1`
- Upstream commit at vendoring time: `6d7b7751354059ee594cf3635e9cdf07780da371`
- Vendored on: 2026-12-05

## What is here

| Path | Origin |
|---|---|
| `src/format.ts`, `src/node.ts`, `src/web.ts`, `src/index.ts` | Verbatim copy of upstream `src/` — the frozen envelope contract. Byte-identical; do not edit. |
| `vectors/inf512-v1.json` | Verbatim cross-language known-answer vectors. The contract for every test. |
| `dist/src/*.js`, `*.d.ts` | Upstream's own `tsc` build output of those sources, used as the runtime in this repo because hrvst runs TypeScript with `node --experimental-strip-types` and does not run `tsc` to emit. Regenerate from the .ts sources if ever upstream changes; keep them in sync. |
| `README.md`, `SECURITY-ENCRYPTION.md` | Verbatim upstream docs. |

## Rules

- Keep `src/` byte-identical so the vectors stay meaningful (`cmp` against upstream before committing).
- Envelope bytes are FROZEN. Never change header layout, alg/kdf codes, or vector files.
- Runtime entry point in this product: `third_party/inf512-v1/dist/src/index.js`
  (Node path) and `.../web.js` (WebCrypto parity tests).
