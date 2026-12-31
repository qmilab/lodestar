# Changelog

Changes to the published `@qmilab/lodestar-*` packages. The `lodestar-*` packages on
PyPI are released at the same version, and are listed here only when they change.

Lodestar is pre-1.0: a **minor** release may break a stable export and says so here;
a patch release does not (see [Public API stability](docs/reference/public-api.md)).

Releases up to 0.6.0 are described in the
[GitHub releases](https://github.com/qmilab/lodestar/releases).

## 0.7.0

### Breaking

- **All packages now require zod 4 (`^4.6.6`).** Every zod 3 release is affected by
  [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), and no
  3.x fix exists. You are affected if you:
  - **combine an exported schema with your own**, such as
    `z.object({ claim: ClaimSchema })`. With zod 3 this no longer compiles and can
    throw at runtime.
  - **register a custom tool or observation schema.** `inputs` and registry schemas
    must be zod 4 schemas to typecheck.
  - **match on zod error text.** The wording changed: `Required` is now
    `Invalid input: expected string, received undefined`.

  If you only call functions and use the exported types, no change is needed. Your
  own code can stay on zod 3 beside Lodestar's copy.
- **Number fields are stricter.** Integer fields refuse values beyond 2^53, and
  number fields refuse `Infinity`.
- **Approvals can be bound to the operation the approver was shown** (ADR-0042).
  - The 0.7.0 `lodestar approve grant` needs `--expect-hash` for a request opened by a
    0.7.0 host. Without it the grant is refused, and the command prints the value to
    use. Update any script that grants approvals.
  - **Upgrade the approver tools as well as the host.** A 0.7.0 host still accepts an
    unbound approval from older or custom tools, which does not show that the approver
    saw the operation.
  - A bound resolution is refused by a verifier older than 0.7.0. Unbound resolutions
    and existing signatures are unaffected.
  - The runtime gate refuses to resume a held action when the log has conflicting
    records for it. It used to take the latest one.
- **The MCP proxy refuses any single message over about 10 MiB.** The limit comes from
  the MCP SDK (1.30 and later), so a fresh install of 0.6.0 may already have it.
  - From a downstream server, the call fails and that server's connection stays closed
    until the proxy restarts. The recorded failure names the limit.
  - From the agent, the whole session ends. It is recorded as `guard.session.failed`
    and the proxy exits 1, where 0.6.0 recorded a normal end and exited 0.

### Security

- `@qmilab/lodestar-guard-mcp` now requires `@modelcontextprotocol/sdk` `^1.32.3`.
  With earlier versions, a 0.6 MB malformed tool result from a downstream server could
  use over 1 GB of memory in the proxy.

### Added

- `ApprovalRequest` can carry `action_type` and `inputs_hash`, and
  `lodestar approve list` shows the tool and its full inputs (ADR-0042, #179).
- `lodestar report <session> --taint <belief_id>` shows everything that depended on
  a belief (#182).

### Unchanged

- Event logs written by 0.4.0, 0.5.0 and 0.6.0 read, hash and project as before, and
  the `EventEnvelope` and `Observation` types are the same.

### Known limitation

- The zod upgrade removes the vulnerable version but does not limit the size of
  untrusted input to Lodestar's own schemas. zod's fix applies to arrays that declare a
  maximum length, and ours do not declare one yet. Tool results reaching the MCP proxy
  are limited by the MCP SDK, as described above.
