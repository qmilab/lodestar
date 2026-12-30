import { readFile } from "node:fs/promises"
import { ResourceScopeSchema } from "@qmilab/lodestar-core"
import {
  ApprovalChannelConfigSchema,
  ApproverAuthoritySchema,
  httpChannelForbidsUnsigned,
} from "@qmilab/lodestar-guard"
import { z } from "zod"

/**
 * Configuration for one downstream MCP server the proxy should manage.
 *
 * v0 supports stdio-spawned downstream servers only (the proxy
 * launches the server as a child process and talks to it via stdin/
 * stdout). HTTP/SSE downstream support is deferred to a later batch
 * when the deployment story needs it.
 */
export const DownstreamServerConfigSchema = z.object({
  /**
   * Logical name. Used as the second segment in the namespaced tool
   * name (`mcp.<name>.<tool>`). Two downstream servers cannot share a
   * name — the proxy enforces uniqueness at startup.
   */
  name: z.string().regex(/^[a-z][a-z0-9_]*$/, "downstream name must match [a-z][a-z0-9_]*"),
  /** Executable to spawn (npx, node, bun, /usr/local/bin/something). */
  command: z.string(),
  /** Arguments to pass to the executable. */
  args: z.array(z.string()).default([]),
  /**
   * Environment variables for the downstream process. Note the proxy
   * does NOT inherit the host process's env by default — the
   * downstream sees only what's listed here (plus the MCP SDK's
   * default-safe inheritance set: PATH, HOME, etc.). This is a
   * sandboxing affordance: secrets in the proxy's env stay in the
   * proxy.
   */
  env: z.record(z.string(), z.string()).optional(),
  /** Working directory for the downstream process. Defaults to the proxy's cwd. */
  cwd: z.string().optional(),
})
export type DownstreamServerConfig = z.infer<typeof DownstreamServerConfigSchema>

/**
 * Per-tool action-contract overrides. Operator-controlled. MCP tool
 * annotations are explicitly NOT trusted as a source for these — the
 * MCP spec marks annotations as "untrusted unless from a trusted
 * server," and the proxy's job is to enforce a policy that survives
 * a hostile downstream. Operators who want to lower trust for a
 * specific tool must declare it here.
 *
 * Tools not mentioned in `tool_defaults` fall back to the
 * conservative defaults documented in `CLAUDE.md` (irreversible,
 * controlled-shell sandbox, L3 trust). That biases toward "refuse
 * unless approved" rather than "approve unless caught."
 */
export const ToolContractDefaultsSchema = z.object({
  reversibility: z.enum(["reversible", "compensable", "irreversible"]),
  /** Maps onto the Lodestar tool's effects + permissions surface. */
  permissions: z
    .array(z.enum(["fs.read", "fs.write", "shell.exec", "network.egress", "secret.sign"]))
    .default([]),
  sandbox: z.enum([
    "read",
    "write-isolated",
    "write-local",
    "controlled-shell",
    "controlled-network",
  ]),
  required_trust_level: z.number().int().min(0).max(5),
  /**
   * Blast radius for the ActionContract. Applied at every invocation
   * of the tool (the proxy can't make this per-call without a
   * heavier API). Mirrors `@qmilab/lodestar-core`'s `BlastRadius`
   * enum.
   */
  blast_radius: z.enum(["self", "session", "project", "external"]).default("self"),
})
export type ToolContractDefaults = z.infer<typeof ToolContractDefaultsSchema>

/**
 * Belief/claim/evidence persistence backend for the proxy session.
 *
 * `memory` (the default) keeps the firewall stores in-process: state
 * lives and dies with the proxy, which is all a single-session audit
 * needs. `postgres` points the three firewall stores at a shared
 * database so two proxy sessions see each other's beliefs — the
 * substrate the `tool-poisoning-cross-session` probe exercises and the
 * only backend under which cross-session provenance checks are
 * meaningful.
 *
 * The connection string is taken from an environment variable named by
 * `connection_string_env`, never embedded in the config file. A DB DSN
 * usually carries a password; keeping it in the environment (not on
 * disk, not in VCS) mirrors the package-wide rule that secrets stay out
 * of declared config. The CLI reads the named variable at startup and
 * fails loudly if it is unset.
 *
 * The `MCPProxy` itself never opens a connection: persistence is wired
 * by injecting already-constructed stores (`MCPProxyOverrides.stores`).
 * The CLI is what reads this field, builds the Postgres stores from the
 * env var, and owns their lifecycle. A `postgres` config that reaches a
 * proxy with no injected stores is a wiring error and the proxy throws
 * rather than silently falling back to in-memory.
 */
export const PersistenceConfigSchema = z.discriminatedUnion("backend", [
  z.object({ backend: z.literal("memory") }),
  z.object({
    backend: z.literal("postgres"),
    /**
     * Name of the environment variable holding the Postgres
     * connection string (e.g. `LODESTAR_DATABASE_URL`). The value is
     * resolved by the CLI at startup, never stored here.
     */
    connection_string_env: z.string().min(1),
  }),
])
export type PersistenceConfig = z.infer<typeof PersistenceConfigSchema>

/**
 * Points the proxy's policy gate at a declarative, signed `Policy` document
 * (`@qmilab/lodestar-core`) instead of the `auto_approve_ceiling` preset.
 *
 * This is what lets an operator declare *richer* holds. The ceiling preset only
 * ever holds at the L4 floor with no authority constraints, so a proxy hold
 * carries only the action's mapped `sensitivity_clearance`. A declarative
 * policy can match a tool with a `require_approval` rule whose
 * `approval.required_authority` names a `min_trust_baseline` or `scope` an
 * approver must additionally clear — and those now flow into the opened
 * `ApprovalRequest` (and so into the `lodestar approve` authority check).
 *
 * The CLI (`lodestar guard mcp-proxy`) reads this field, loads + `compile()`s
 * the document (verifying its signature) and injects the resulting
 * `CompiledPolicy` into the proxy. The proxy never reads the file itself — the
 * same separation as `persistence`: the proxy receives constructed
 * dependencies, the CLI owns the I/O. See `compileProxyPolicy`.
 *
 * When `policy` is set it *is* the gate; `auto_approve_ceiling` is ignored (it
 * only builds the fallback preset when no `policy` is declared).
 */
export const ProxyPolicyConfigSchema = z.object({
  /**
   * Path to the signed `Policy` JSON document, resolved relative to the proxy
   * config file's own directory (so a config + its policy can ship together).
   */
  file: z.string().min(1),
  /**
   * Permit an unsigned (draft) policy document. Security-relevant: an active
   * policy must be signed (`v02-delta.md` §5). Defaults to `false`; set `true`
   * only for an explicit, logged development draft — never the production path.
   * Mirrors `compile()`'s `allow_unsigned` option.
   */
  allow_unsigned: z.boolean().default(false),
})
export type ProxyPolicyConfig = z.infer<typeof ProxyPolicyConfigSchema>

/**
 * One operator-pinned approver: an `actor_id` and the SPKI-PEM Ed25519 public
 * key whose private half that approver signs resolutions with. This set is the
 * trust root for the separate-process approval path — only a resolution signed
 * by a key listed here can un-park a held action.
 */
export const AuthorizedApproverSchema = z.object({
  /** actor_id the approver signs as; must equal the resolution's `approver_id`. */
  actor_id: z.string().min(1),
  /** Ed25519 public key, SPKI PEM (the form `lodestar approve keygen` emits). */
  public_key: z.string().min(1),
  /**
   * This approver's **authority** — required only to satisfy a `quorum >= 2`
   * rule (ADR-0041), ignored on the single-approver path (where the resolver
   * still self-declares, as it always has).
   *
   * Quorum needs two orthogonal things and the key answers only one of them.
   * The key proves *authenticity* ("an operator-pinned key signed this exact
   * resolution"); this field proves *eligibility* ("this approver satisfies the
   * request's `required_authority`"). The signed resolution deliberately carries
   * no authority — self-attested authority is not authority — so without an
   * operator-held record here, a rule reading `{ required_authority: {
   * sensitivity_clearance: "secret" }, quorum: 3 }` would be satisfied by *any
   * three pinned approvers*. That is not a corner case: every opened request
   * carries at least the action's mapped sensitivity, so the gap would bite on
   * every quorum rule.
   *
   * Deliberately narrower than a full core `Actor`: it is exactly the fields the
   * authority predicate reads. An operator declares *authority*, not an identity
   * record — fabricated `kind` / `display_name` / `created_at` ceremony in a
   * security-relevant config is a place for mistakes to hide.
   *
   * Read at **evaluation time**, never snapshotted at request time, so demoting
   * an approver mid-collection stops their vote counting exactly as revoking
   * their key does.
   */
  authority: ApproverAuthoritySchema.optional(),
})
export type AuthorizedApprover = z.infer<typeof AuthorizedApproverSchema>

/**
 * Signed-approval policy for the *separate-process* resolver path. The side-
 * channel `<request_id>.json` file carries only a claimed `approver_id` string;
 * anything that can write the `.approvals/` directory could forge it. Pinning
 * approver public keys here turns the trust root from "can write the file" into
 * "holds the approver private key": the proxy verifies a resolution's Ed25519
 * signature against `authorized_keys` before promoting it, and a forged /
 * unsigned / unpinned-signer resolution never un-parks the action.
 *
 * Security-relevant, so there is no silent default: a proxy that can wait for an
 * out-of-band resolution (`approval_timeout_ms > 0`) must either pin at least one
 * approver key here, or explicitly opt out with `allow_unsigned: true`. The
 * schema rejects the gap at parse (mirrors the policy `allow_unsigned`
 * discipline).
 */
export const ApprovalsConfigSchema = z.object({
  authorized_keys: z.array(AuthorizedApproverSchema).default([]),
  /**
   * Permit an unsigned side-channel resolution to un-park a held action.
   * Defaults to `false`. Set `true` only for a trusted local / development
   * setup where the `.approvals/` directory is not a forgery surface — never the
   * production cross-process path. The in-process `guard.wrap()` resolver is
   * unaffected either way (same trusted process, no side-channel).
   *
   * Forbidden when `channel.kind: "http"` (see {@link httpChannelForbidsUnsigned}):
   * a remote approval channel is a forgery surface only the signature gate closes,
   * so it must be signature-verified — an unsigned remote channel is unrepresentable.
   */
  allow_unsigned: z.boolean().default(false),
  /**
   * Where the proxy reads an out-of-band resolution from (ADR-0015). Omitted →
   * the local signed `.approvals/` file side-channel (today's behaviour,
   * byte-for-byte; the proxy coalesces an absent channel to `{ kind: "file" }`).
   * `{ kind: "http", endpoint, … }` points the hold loop at a remote approval
   * service. Optional rather than defaulted so an existing config that omits it
   * keeps its exact inferred shape — no field appears that a literal-config host
   * must now supply. The signature gate (`authorized_keys`) is unchanged and runs
   * AFTER transport regardless of channel, so the channel can only delay an
   * approval, never forge one. An `http` channel additionally requires a pinned
   * key and forbids `allow_unsigned` (the superRefine below). See
   * {@link ApprovalChannelConfigSchema}.
   */
  // Unwrapped first: the shared schema carries a default, and in zod 4 a default
  // inside `.optional()` fills an absent key instead of leaving it absent.
  channel: ApprovalChannelConfigSchema.unwrap().optional(),
})
export type ApprovalsConfig = z.infer<typeof ApprovalsConfigSchema>

/**
 * True when a proxy config would promote an UNAUTHENTICATED out-of-band approval:
 * it can wait for one (`approval_timeout_ms > 0`) but pins no approver key and has
 * not set `allow_unsigned`. The single source of truth shared by the
 * `ProxyConfigSchema` superRefine and the `MCPProxy` constructor guard, so the
 * parse-time and construct-time checks can never disagree. Uses fully-safe
 * optional access so a partial literal config (Zod defaults not applied — e.g. a
 * library host's `approvals: { allow_unsigned: false }` with no `authorized_keys`)
 * is evaluated, not crashed.
 */
export function hasUnauthenticatedApprovalGap(config: {
  approval_timeout_ms?: number
  approvals?: { authorized_keys?: ReadonlyArray<unknown>; allow_unsigned?: boolean }
}): boolean {
  // Coalesce a missing timeout to 0, exactly as the hold path does
  // (`this.config.approval_timeout_ms ?? 0`). A literal config that OMITS the
  // field does not wait for — and so never promotes — an out-of-band approval, so
  // it has no forgery surface and must not be flagged (a bare `<= 0` test would
  // read `undefined <= 0` as false and wrongly report a gap).
  const timeoutMs = config.approval_timeout_ms ?? 0
  if (timeoutMs <= 0) return false
  const hasPinnedKey = (config.approvals?.authorized_keys?.length ?? 0) > 0
  const allowsUnsigned = config.approvals?.allow_unsigned === true
  return !hasPinnedKey && !allowsUnsigned
}

/**
 * Top-level proxy config. The CLI loads this from a path on disk.
 *
 * Round 5 invariant: the proxy MUST receive a real session_id and
 * project_id from the host. `session_id: "auto"` means "the proxy
 * generates a fresh UUID at startup and propagates it"; any other
 * value pins the session for reproducibility. Stub values like
 * `"session-stub"` are intentionally not accepted — the schema
 * rejects them.
 */
export const ProxyConfigSchema = z
  .object({
    project_id: z
      .string()
      .min(1)
      .refine((v) => v !== "project-stub", {
        message: "project_id 'project-stub' is reserved for test fixtures",
      }),
    actor_id: z.string().min(1),
    session_id: z.union([
      z.literal("auto"),
      z
        .string()
        .min(1)
        .refine((v) => v !== "session-stub", {
          message: "session_id 'session-stub' is reserved for test fixtures",
        }),
    ]),
    /** Where the event log NDJSON files are written. */
    log_root: z.string().default(".lodestar/events"),
    /**
     * Scope tagged on every Claim, Belief, and ActionContract this
     * proxy session emits. Mirrors `@qmilab/lodestar-core`'s
     * `ResourceScope`: `{ level, identifier }`.
     */
    default_scope: ResourceScopeSchema,
    default_sensitivity: z
      .enum(["public", "internal", "confidential", "secret"])
      .default("internal"),
    /**
     * Trust ceiling for the auto-approve policy. Tools with
     * `required_trust_level` ≤ this ceiling are auto-approved; higher
     * requires explicit approval.
     *
     * Range is 0..3. With the Policy Kernel's graduated `autoApprovePolicy`,
     * the trust-ladder floor makes L4 (external/shared) *always* require
     * approval and L5 prohibited — neither is an expressible auto-approve
     * ceiling, and `autoApprovePolicy()` throws on a ceiling of 4 or 5. We
     * mirror that bound here to fail at config-load time instead. An L4 tool
     * is held regardless of this ceiling (see `approval_timeout_ms`).
     *
     * Ignored when `policy` is set — a declarative policy document is the gate in
     * full, and this ceiling only builds the fallback preset when no `policy` is
     * declared.
     */
    auto_approve_ceiling: z.number().int().min(0).max(3).default(2),
    /**
     * Optional declarative policy document that becomes the proxy's gate. When
     * set, the CLI compiles + injects it and `auto_approve_ceiling` is ignored.
     * This is the path to richer holds — a `require_approval` rule whose
     * `required_authority` names a `min_trust_baseline` / `scope` an approver must
     * clear. See {@link ProxyPolicyConfigSchema}.
     */
    policy: ProxyPolicyConfigSchema.optional(),
    /**
     * First-party sentinel ids to run over this session's event stream and wire
     * into the gate's arbitrate hook (ADR-0001 / ADR-0003). Each id resolves
     * against the harness `FIRST_PARTY_SENTINELS` registry — e.g.
     * `"suspicious-memory-origin"`, `"low-confidence-action"`,
     * `"anomalous-tool-sequence"`. When non-empty, the CLI compiles `policy` *with*
     * a `SentinelArbiter` and the proxy synthesizes a `decision.made` per action
     * (the opaque-agent decision source) so a belief-scoped alert can hold the
     * dependent tool call.
     *
     * Requires `policy` to be set — arming the bare `auto_approve_ceiling` preset is
     * not expressible in v0 (it is not a declarative document the host can compile
     * with arbitration). This is enforced: the schema rejects a
     * `sentinels`-without-`policy` config at parse, and the `MCPProxy` constructor
     * additionally throws if `sentinels` is declared but no arbiter was injected, so
     * a declared sentinel can never be silently unenforced. Omit (or `[]`) and the
     * proxy runs with no sentinels — exactly today's behaviour.
     */
    sentinels: z.array(z.string()).optional(),
    /**
     * How long (milliseconds) the proxy waits on a held action for an
     * out-of-band resolution before timing out.
     *
     * A `tools/call` is request/response, so the proxy cannot hold one open
     * indefinitely without tripping the wrapped agent's client timeout. When an
     * action is held (an L4 tool the trust-ladder floor parks at
     * `pending_approval`), the proxy emits `approval.requested@1` and then polls
     * the event log up to this deadline for an `approval.granted@1` /
     * `approval.denied@1` written out-of-band (the `lodestar approve` CLI, the
     * approval UI). On a grant it un-parks and runs the tool; on a deny or a
     * deadline pass it returns a synthetic result the agent re-plans around
     * (`_lodestar.kind` = `approval_denied` / `approval_timeout`). A timed-out
     * hold is a soft denial the agent re-proposes — durable resume is deferred.
     *
     * Defaults to **0** = do not wait: surface the hold immediately as
     * `approval_required` (the conservative, backward-compatible default — set
     * a positive value below the client's timeout to enable out-of-band
     * approval). Keep it comfortably under the wrapped agent's `tools/call`
     * timeout.
     *
     * Both resolver paths are safe. An *in-process* resolver writes
     * `approval.granted@1` to the log directly (it shares the single-writer
     * mutex). The *separate-process* `lodestar approve` CLI instead drops a
     * side-channel file the proxy promotes into its own log (the proxy stays the
     * sole writer — the event-log writer's process-local counters never collide).
     */
    approval_timeout_ms: z.number().int().min(0).default(0),
    /**
     * Signed-approval policy for the separate-process resolver path. Pins the
     * approver public keys the proxy verifies a side-channel resolution against
     * before promoting it. Omitted is only valid when the proxy never waits for
     * an out-of-band resolution (`approval_timeout_ms === 0`); otherwise the
     * superRefine below requires either a pinned key or an explicit
     * `allow_unsigned`. See {@link ApprovalsConfigSchema}.
     */
    approvals: ApprovalsConfigSchema.optional(),
    downstream_servers: z
      .array(DownstreamServerConfigSchema)
      .min(1)
      .refine((servers) => new Set(servers.map((s) => s.name)).size === servers.length, {
        message:
          "downstream_servers[*].name must be unique; two entries with the same " +
          "name would map their tools to the same `mcp.<name>.<tool>` namespace " +
          "and make tool_defaults ownership + audit trail ambiguous",
      }),
    tool_defaults: z.record(z.string(), ToolContractDefaultsSchema).default({}),
    /**
     * Where the firewall's belief/claim/evidence stores live. Omitted (or
     * `{ backend: "memory" }`) means in-memory, single-session — the
     * default. Set `{ backend: "postgres", connection_string_env: "..." }`
     * for a session that shares durable state with other sessions. See
     * {@link PersistenceConfigSchema}.
     */
    persistence: PersistenceConfigSchema.optional(),
  })
  .superRefine((config, ctx) => {
    // `sentinels` is a security-relevant setting that must never be silently
    // ignored. It can only be wired into the gate by compiling a declarative
    // `policy` *with* arbitration (the `auto_approve_ceiling` preset is not a
    // document the host can compile with a `SentinelArbiter`). A config that
    // declares sentinels but no policy would otherwise parse and then run with
    // those sentinels UNENFORCED — reject it at the schema so both the CLI and any
    // library host using `loadProxyConfig` fail fast (mirrors the "no silent
    // defaults for security-relevant settings" norm; the proxy constructor catches
    // the remaining direct-construction case).
    if ((config.sentinels?.length ?? 0) > 0 && config.policy === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sentinels"],
        message:
          "`sentinels` requires `policy`: a declarative policy document is needed to compile the gate with arbitration — the auto_approve_ceiling preset cannot be armed with sentinels. Declare a `policy`, or remove `sentinels`.",
      })
    }
    // Signed approvals: a proxy that waits for an out-of-band resolution
    // (`approval_timeout_ms > 0`) promotes whatever lands in the side-channel.
    // That file's `approver_id` is a plain string — anything that can write the
    // `.approvals/` directory could forge a grant — so the promotion path must
    // verify an Ed25519 signature against a pinned approver key. Require the
    // operator to either pin at least one key or explicitly opt out with
    // `allow_unsigned: true`. No silent default for a security-relevant setting;
    // mirrors the policy `allow_unsigned` discipline. The same predicate is
    // re-checked in the MCPProxy constructor (a literal-config library host
    // bypasses this superRefine); they share `hasUnauthenticatedApprovalGap` so
    // the two guards can never drift.
    if (hasUnauthenticatedApprovalGap(config)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["approvals"],
        message:
          "`approval_timeout_ms > 0` lets the proxy promote an out-of-band approval from the side-channel, whose `approver_id` is unauthenticated. Pin at least one `approvals.authorized_keys` entry so resolutions are signature-verified, or set `approvals.allow_unsigned: true` to explicitly accept unsigned resolutions (a trusted local / development setup only).",
      })
    }
    // An HTTP approval channel (ADR-0015) reads resolutions from a remote
    // service — a forgery surface only the Ed25519 gate closes — so an *unsigned*
    // HTTP channel must be unrepresentable: it requires a pinned approver key and
    // forbids `allow_unsigned`. Shared with the MCPProxy constructor via
    // `httpChannelForbidsUnsigned` so the two guards can never drift. The file
    // channel is exempt (the trusted-local `.approvals/` escape stays).
    const httpGuard = httpChannelForbidsUnsigned(config.approvals ?? {})
    if (!httpGuard.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["approvals", "channel"],
        message: httpGuard.reason,
      })
    }
  })
export type ProxyConfig = z.infer<typeof ProxyConfigSchema>

/**
 * Load and validate a proxy config from a JSON file on disk.
 *
 * Throws if the file is missing, malformed, or fails Zod validation.
 * Callers (the CLI) surface those errors to the operator; the proxy
 * itself never silently substitutes defaults for security-relevant
 * fields.
 */
export async function loadProxyConfig(path: string): Promise<ProxyConfig> {
  const raw = await readFile(path, "utf8")
  const parsed: unknown = JSON.parse(raw)
  return ProxyConfigSchema.parse(parsed)
}
