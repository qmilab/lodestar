# ADR-0043: Move to zod 4 without changing what recorded data parses

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** Nandan, Claude
- **Related:** GHSA-mrhx-c7xc-m3w5, qmilab/asterism#193, `CHANGELOG.md`,
  `docs/reference/public-api.md`, `packages/core/src/schemas/iso-datetime.ts`,
  `packages/trace/test-fixtures/event-logs/README.md`

## Context

GHSA-mrhx-c7xc-m3w5 (high, memory exhaustion) covers every zod below 4.6.6 and has
no 3.x fix. Our `^3.23.8` ranges kept every downstream install on an affected
version.

The type errors in a zod 4 move are small and visible. The behaviour changes are
not: the unit tests passed unchanged on zod 4 while the event-log reader had
stopped accepting logs that published releases write. `EventLogReader` parses every
line, so one refused envelope makes the whole log unreadable. Comparing 170 schemas
on both versions over about 18,000 generated inputs found:

- **A missing `z.unknown()` key is now an error.** `ctx.emit(type, undefined)`
  writes an envelope with no `payload` key, in every release so far.
- **`.datetime()` is narrower.** It refuses `+0530` and times without seconds.
- **A default inside `.optional()` now fills an absent key.** An omitted
  `approvals.channel` came back as `{ kind: "file" }`.
- **`.url()` trims.** An npm pack source sits inside a signed index that is verified
  after parsing, so a trimmed registry URL breaks a valid signature.
- **Numbers.** `.int()` refuses values beyond 2^53 and `z.number()` refuses
  `Infinity`.

Separately, TypeScript 5.6.3 and 5.7.3 emit a syntactically invalid
`guard-mcp/dist/config.d.ts` from zod 4's types: a comment from another file lands
inside a type argument. That breaks consumers even with `skipLibCheck`. 5.8.3 and
5.9.3 emit it correctly.

## Decision

1. Require `zod ^4.6.6` and build with TypeScript 5.9.3.
2. **Recorded data keeps parsing as it did.** Untyped object fields are
   `z.unknown().optional()`, which also keeps the inferred types (`payload?:
   unknown`). Timestamps use a pattern we own, equal to zod 3.25's. Registry URLs
   are checked but never rewritten. The two host configs unwrap the channel default
   before making it optional. This preserves the locked v0.2 schema; it does not
   change it.
3. Accept zod's number changes. JSON cannot carry `Infinity`, and an integer beyond
   2^53 has already lost precision. The approval channel's `endpoint` is also
   trimmed; it is configuration, never signed or recorded.
4. Pin the result with logs written by the published 0.4.0, 0.5.0 and 0.6.0
   packages, checked for reading, hashes, projection and byte-identical rewriting.
5. Release it as **0.7.0**. Exported schemas are zod 4 objects, which breaks anyone
   composing them with zod 3, and `public-api.md` allows that only in a minor.

## Consequences

- Downstream installs can resolve a patched zod.
- **The upgrade does not bound our own input.** zod's fix rejects an oversized array
  early only when the schema sets `.max()`. No Lodestar array does, so an
  unbounded array of invalid elements still builds one issue per element. Size
  limits at the untrusted boundaries are separate work, because each limit is a new
  behaviour that needs its own decision.
- A new untyped object field needs `.optional()` if a recorded value may be absent.
- zod's error wording changed. Nothing in this repo matches on it.

## Alternatives considered

- **Accept both majors (`^3.25 || ^4`).** Leaves installs on the affected version,
  and one set of `.d.ts` files cannot describe both.
- **Import `zod/v4` from zod 3.25.** Still inside the affected range.
- **Let the reader skip lines it cannot parse.** Silently drops audit records.
- **Work around the `.d.ts` bug on TypeScript 5.6.3.** Fragile: any schema that
  embeds another package's schema could trigger it again.
