import { randomUUID } from "node:crypto"
import { resolve as resolvePath } from "node:path"
import type { Tool as MCPTool } from "@modelcontextprotocol/sdk/types.js"
import {
  ActionKernel,
  type ApprovalOutcome,
  type PolicyGate,
  type PreconditionChecker,
  lookupTool,
  unregisterTool,
} from "@qmilab/lodestar-action-kernel"
import {
  CognitiveCore,
  ExplanationGenerator,
  InMemoryWorldModel,
  type IngestResult,
} from "@qmilab/lodestar-cognitive-core"
import {
  ApprovalDeniedPayloadSchema,
  ApprovalGrantedPayloadSchema,
  FIREWALL_EVENT_SCHEMA_VERSION,
  FirewallAuditPayloadSchema,
  GUARD_APPROVAL_SIGNATURE_REJECTED_EVENT_TYPE,
  GUARD_APPROVAL_SIGNATURE_REJECTED_SCHEMA_VERSION,
  SENTINEL_ALERTED_EVENT_TYPE,
  SENTINEL_ALERTED_SCHEMA_VERSION,
  contentSensitivityForAction,
  firewallEventType,
  isAboveCeiling,
} from "@qmilab/lodestar-core"
import type {
  Action,
  ActionContract,
  ApprovalDeniedPayload,
  ApprovalGrantedPayload,
  ApprovalRequest,
  Decision,
  EventEnvelope,
  GuardApprovalSignatureRejectedPayload,
  Observation,
  Reversibility,
  Sensitivity,
  Signature,
} from "@qmilab/lodestar-core"
import { EventLogReader, EventLogWriter, canonicalHash } from "@qmilab/lodestar-event-log"
import {
  ApprovalSignatureError,
  QUORUM_REACHED_EVENT,
  alwaysHoldsChecker,
  approverRosterFrom,
  assertQuorumRoster,
  assertValidApproverKeys,
  autoApprovePolicyCompiled,
  bindOutcomeToRequest,
  canonicalApprovalResolutionHash,
  canonicalForExecution,
  evaluateQuorum,
  expireRequest,
  holdEvaluationForParkedAction,
  needsQuorum,
  openApprovalRequest,
  quorumDeniedOutcome,
  quorumGrantedOutcome,
  quorumOptions,
  quorumReachedPayload,
  quorumRosterShortfall,
  quorumShortfallReason,
  representationMismatch,
  resolutionIsAuthentic,
  verifyApprovalSignature,
} from "@qmilab/lodestar-guard"
import type {
  ApprovalResolutionDoc,
  CompiledPolicy,
  PolicyEvaluation,
  QuorumEvaluation,
  QuorumRoster,
  QuorumVote,
  SentinelArbiter,
} from "@qmilab/lodestar-guard"
import {
  type BeliefStore,
  type ClaimStore,
  type EvidenceStore,
  InMemoryBeliefStore,
  InMemoryClaimStore,
  InMemoryEvidenceStore,
  MemoryFirewall,
} from "@qmilab/lodestar-memory-firewall"
import {
  type ApprovalChannel,
  type ApprovalRef,
  type ApprovalResolution,
  type SecretValue,
  createApprovalChannel,
  httpChannelForbidsUnsigned,
  resolutionToOutcome,
} from "./approvals-channel.js"
import {
  type ProxyConfig,
  type ToolContractDefaults,
  hasUnauthenticatedApprovalGap,
} from "./config.js"
import { DownstreamConnection } from "./downstream.js"
import {
  MCPAwareEvidenceLinker,
  type MCPToolResultObservationPayload,
  registerMCPProxyExtractors,
} from "./observation.js"
import {
  type CallToolContentBlock,
  type CallToolResultLike,
  buildPolicyDeniedResult,
} from "./policy-result.js"
import {
  CONSERVATIVE_TOOL_DEFAULTS,
  namespacedToolName,
  registerDownstreamToolsWithKernel,
  sanitizeAdvertisedTool,
} from "./tool-adapter.js"
import { UpstreamServer } from "./upstream.js"

const SERVER_INFO = {
  name: "lodestar-guard-mcp",
  version: "0.1.5",
} as const

/**
 * The `made_by` (and emitted `decision.made` envelope `actor_id`) of a decision
 * the proxy **synthesizes** from the causal-recency window — the opaque-agent
 * decision source (ADR-0003). A wrapped MCP agent speaks `tools/call` only and
 * cannot declare its `belief_dependencies`, so the proxy invents the link from
 * "the beliefs adopted since the previous action". Attributing it to this
 * dedicated actor — never the governed agent — keeps the audit honest: a
 * synthesized decision is visibly the proxy's inference, not a forged agent
 * claim. Mirrors how a `sentinel.alerted` is attributed to the sentinel actor.
 */
export const PROXY_DECISION_SYNTHESIS_ACTOR = "lodestar-proxy-synthesis"

/**
 * Optional dependency injection for tests and probes. Production
 * callers use the defaults: the proxy constructs an UpstreamServer
 * that speaks stdio and DownstreamConnections that spawn child
 * processes. Tests substitute these to drive the proxy in-process.
 */
export interface MCPProxyOverrides {
  /**
   * Construct downstream connections from config. Probes substitute
   * this with an in-process fake that exposes synthetic tools and
   * returns canned CallToolResults — including hostile-content
   * fixtures for the injection-defense probe.
   */
  downstreamFactory?: (config: ProxyConfig) => DownstreamConnection[]
  /**
   * Construct an upstream server. Probes substitute this with an
   * in-process loopback that drives `tools/call` invocations
   * directly without a stdio transport.
   */
  upstreamFactory?: (
    tools: MCPTool[],
    handler: (req: {
      name: string
      arguments: Record<string, unknown>
    }) => Promise<CallToolResultLike>,
  ) => UpstreamServer
  /**
   * Override the policy gate. Defaults to the graduated `autoApprovePolicy`
   * ceiling compiled from `config.auto_approve_ceiling`.
   *
   * Accepts either a bare `PolicyGate` or a full `CompiledPolicy`. The kernel
   * only ever needs the gate, but a `CompiledPolicy` additionally lets the hold
   * path re-run its pure `evaluate()` to recover a matched `require_approval`
   * rule's `required_authority` (`min_trust_baseline` / `scope`) for the opened
   * `ApprovalRequest`. A bare `PolicyGate` cannot expose that, so a hold under
   * one carries only the action's mapped `sensitivity_clearance`. This is the
   * seam the CLI uses to inject a compiled `ProxyConfig.policy` document.
   */
  policyGate?: PolicyGate | CompiledPolicy
  /**
   * Override the precondition checker. Defaults to
   * `alwaysHoldsChecker` (MCP tools don't currently emit
   * preconditions; a future batch may add some).
   */
  preconditionChecker?: PreconditionChecker
  /**
   * Inject the firewall's belief/claim/evidence stores instead of the
   * default per-session in-memory ones. This is the seam that gives a
   * proxy durable, cross-session state: point two proxy sessions at the
   * same Postgres-backed stores (via
   * `createPostgresStores` from `@qmilab/lodestar-memory-firewall/postgres`)
   * and session B sees the beliefs session A persisted. The
   * `tool-poisoning-cross-session` probe uses this, and so does the CLI
   * when `config.persistence.backend === "postgres"`.
   *
   * The proxy treats injected stores as caller-owned: it never opens or
   * closes their underlying connection. Whoever constructs them (the
   * probe, the CLI) is responsible for `ensureSchema()` beforehand and
   * `close()` after `stop()`.
   */
  stores?: {
    claims: ClaimStore
    beliefs: BeliefStore
    evidence: EvidenceStore
  }
  /**
   * Wire the sentinel→action bridge into the proxy (ADR-0001 / ADR-0003). When
   * present, the proxy (a) feeds every event it emits to `arbiter.observe()` and
   * surfaces the alerts it returns as `sentinel.alerted@1`, and (b) **synthesizes**
   * a `decision.made` from the arbiter's causal-recency window before each action
   * — the opaque-agent decision source — so a belief-scoped sentinel alert can
   * gate the dependent tool call through the existing hold path.
   *
   * The `policyGate` MUST be a `CompiledPolicy` compiled from the **same** arbiter
   * (use `compileWithSentinels(policy, { sentinels, … })` and pass its matched
   * `{ gate, arbiter }` pair here). The proxy cannot statically verify that
   * binding (the F6 deferred item); a mismatch observes-but-does-not-gate.
   *
   * Omit it and the proxy behaves exactly as it does today: it feeds nothing,
   * synthesizes nothing, and its event stream is byte-for-byte unchanged. The
   * arbiter is single-session — pass a fresh one per proxy.
   */
  arbiter?: SentinelArbiter
  /**
   * Override the approval transport (ADR-0015) — *where* the hold loop reads an
   * out-of-band resolution and how it announces a hold. Defaults to the channel
   * built from `config.approvals.channel` (the local `.approvals/` file channel
   * unless `{ kind: "http" }`). This is the seam a probe (or a library host)
   * injects an in-process / stub channel through. The signature gate is unchanged
   * and runs AFTER `fetch` regardless of channel, so a hostile channel can only
   * delay an approval, never forge one.
   */
  approvalChannel?: ApprovalChannel
  /**
   * Resolve a `token_env` name (from `config.approvals.channel.token_env`) into the
   * bearer secret for the HTTP approval channel. The proxy never reads
   * `process.env` itself (invariant 9 / no host-env passthrough); the host (the
   * CLI) injects this resolver. Only consulted when the default HTTP channel is
   * built from config — ignored when `approvalChannel` is injected directly.
   */
  resolveApprovalToken?: (envName: string) => SecretValue
  /**
   * Override the M-of-N quorum roster (ADR-0041) — the pinned approver keys
   * (authenticity) plus the operator-supplied authority map (eligibility).
   * Defaults to the roster derived from `config.approvals.authorized_keys[]`,
   * where each entry may declare an `authority`. This is the seam a probe (or a
   * library host that holds its rosters in code) injects through; it does not
   * relax any check — `evaluateQuorum` applies the same two gates either way.
   */
  quorumRoster?: QuorumRoster
}

/**
 * The composed MCP proxy. Owns one session: one event log, one
 * firewall, one cognitive core, one kernel, one upstream server,
 * one set of downstream connections.
 *
 * Lifetime is a single MCP session — from the wrapped agent's
 * `initialize` to its stdio close. The proxy is not multi-tenant:
 * if the operator wants a second wrapped agent, they spin up a
 * second proxy.
 */
export class MCPProxy {
  private readonly sessionId: string
  private readonly logRoot: string
  private readonly writer: EventLogWriter
  private readonly downstreams: DownstreamConnection[]
  private readonly policyGate: PolicyGate
  /**
   * The compiled policy behind {@link policyGate}, when one is available — the
   * default ceiling preset, or a `CompiledPolicy` override (the CLI's compiled
   * `ProxyConfig.policy`). Held so {@link resolveProxyHold} can re-run its pure
   * `evaluate()` to recover a matched rule's `required_authority`. `undefined`
   * when the gate is a bare `PolicyGate` override, where no such re-derivation
   * is possible and a hold falls back to the parked action's audit.
   */
  private readonly compiledPolicy?: CompiledPolicy
  private readonly preconditionChecker: PreconditionChecker
  private readonly upstreamFactory?: MCPProxyOverrides["upstreamFactory"]
  private readonly injectedStores?: MCPProxyOverrides["stores"]
  /**
   * The sentinel→action bridge, when wired (ADR-0003). Drives the arbiter feed in
   * {@link emit} and the decision synthesis in {@link handleCallTool}. `undefined`
   * leaves the proxy in its pure, pre-sentinel behaviour.
   */
  private readonly arbiter?: SentinelArbiter
  /**
   * The approval transport (ADR-0015): where {@link waitForResolution} reads an
   * out-of-band resolution and how {@link resolveProxyHold} announces a hold and
   * consumes a promoted one. The default `.approvals/` file channel, an `http`
   * channel from config, or an injected override. The signature gate
   * ({@link resolutionVerified}) is untouched and runs AFTER `fetch`, so this only
   * mediates the *source*, never the forgery boundary.
   */
  private readonly approvalChannel: ApprovalChannel
  /**
   * Egress ceiling for the advisory `announce` POST (ADR-0014 hard requirement 3,
   * ADR-0015). A hold whose action content sensitivity outranks this is not
   * announced — the same locked sensitivity ceiling the shipper / otel-exporter
   * apply, here on the proxy's one outbound approval-channel egress. Read from an
   * `http` channel's `announce_sensitivity_ceiling` (default `internal`); the file
   * channel has no `announce`, and an injected channel defaults to `internal`.
   */
  private readonly announceCeiling: Sensitivity
  /**
   * The M-of-N quorum roster (ADR-0041), or `undefined` when no pinned approver
   * declares an `authority` — in which case this proxy cannot adjudicate a quorum
   * at all, and the constructor has already refused a policy that declares one.
   */
  private readonly quorumRoster: QuorumRoster | undefined
  /**
   * Canonical hashes of the resolutions already promoted into the log this
   * session, so the quorum hold loop cannot write the SAME vote twice.
   *
   * The single-approver path never needed this: it returns on the first valid
   * resolution, so a file it promoted is never re-read. A quorum hold keeps
   * polling, and `consume` is deliberately fire-and-forget (a slow remote DELETE
   * must not eat the approval budget) — so without this a not-yet-deleted file
   * would be re-promoted every poll, filling the log with duplicate
   * `approval.granted@1` events for one vote. `evaluateQuorum` would still count
   * that approver once (it dedups by `actor_id`), so this is an audit-integrity
   * guard, not a counting one.
   */
  private readonly promotedVoteHashes = new Set<string>()

  private firewall?: MemoryFirewall
  private evidenceStore?: EvidenceStore
  private cognitive?: CognitiveCore
  private kernel?: ActionKernel
  private upstream?: UpstreamServer
  private namespacedTools: MCPTool[] = []
  /**
   * Captures keyed by the kernel action's `id` (which the kernel
   * also uses as `observation.source.invocation_id`). Concurrent
   * `tools/call` requests would have raced on a single-slot capture
   * box — the observation sink for call A could overwrite the slot
   * before call B's `handleCallTool` read it, leaking A's
   * observation into B's response or throwing
   * "completed without producing an observation". Per-invocation
   * keying makes each call atomic with respect to the others.
   */
  private readonly captures = new Map<string, { observation: Observation; ingest: IngestResult }>()
  /**
   * Names this proxy registered with the action-kernel tool
   * registry. Tracked for two reasons:
   *
   *   1. `stop()` deregisters every entry so the process can recycle
   *      the names cleanly for a subsequent `MCPProxy`. Without
   *      this, a second proxy in the same process would either fail
   *      to register (registry rejects duplicates) or, worse,
   *      silently route through a stale closure bound to a dead
   *      child process.
   *
   *   2. `handleCallTool` gates on membership here BEFORE consulting
   *      `lookupTool`. The action-kernel registry is process-wide,
   *      so without this gate a wrapped agent connected to one
   *      proxy could invoke tools any other part of the host had
   *      registered (another in-process proxy, a library consumer
   *      that pre-registered `fs.read`, …) and trigger an execution
   *      that wouldn't conform to `mcp.tool_result@1`. Codex round 5
   *      flagged this as a security + correctness gap.
   *
   * `Set` for O(1) membership checks. Insertion-order iteration on
   * deregister is sufficient — the action-kernel registry doesn't
   * care about order.
   */
  private readonly registeredToolNames: Set<string> = new Set()
  private started = false
  /**
   * Set true at the very start of `stop()` so an in-flight approval wait
   * (`waitForResolution`) bails promptly instead of resolving/executing against
   * a half-torn-down proxy (tools deregistered, session ended). Distinct from
   * `started`, which `stop()` only clears after teardown completes.
   */
  private stopping = false
  /**
   * Request ids for which a side-channel resolution failed signature
   * verification and we already emitted a `guard.approval.signature_rejected`
   * diagnostic. A forged file persists on disk and would be re-read every poll;
   * this dedupes the warning to once per request so the log is not spammed while
   * the action runs out its deadline to `approval_timeout`.
   */
  private readonly warnedSignatureRejections = new Set<string>()

  constructor(
    public readonly config: ProxyConfig,
    overrides?: MCPProxyOverrides,
  ) {
    this.sessionId = config.session_id === "auto" ? `session-${randomUUID()}` : config.session_id
    this.logRoot = resolvePath(process.cwd(), config.log_root)
    this.writer = new EventLogWriter(this.logRoot)
    this.downstreams =
      overrides?.downstreamFactory?.(config) ??
      config.downstream_servers.map((entry) => new DownstreamConnection(entry, SERVER_INFO))
    const gateOverride = overrides?.policyGate
    if (gateOverride === undefined) {
      // Default: the graduated ceiling preset, kept as a `CompiledPolicy` so the
      // hold path goes through `evaluate()` uniformly. (The preset has no
      // `require_approval` rule, so its only holds are the L4 floor's, whose
      // authority is `{}` — but keeping the compiled handle means the one code
      // path serves both the preset and a richer injected policy.)
      this.compiledPolicy = autoApprovePolicyCompiled({
        auto_approve_up_to: config.auto_approve_ceiling as 0 | 1 | 2 | 3,
        approver_id: `policy:auto-approve-up-to-${config.auto_approve_ceiling}`,
      })
      this.policyGate = this.compiledPolicy.gate
    } else if (typeof gateOverride === "function") {
      // A bare `PolicyGate`: the kernel has all it needs, but a hold cannot
      // re-derive a matched rule's authority — it falls back to the parked
      // action's audit (authority `{}`).
      this.policyGate = gateOverride
    } else {
      // A `CompiledPolicy`: use its gate, and keep the compiled handle so a hold
      // can re-run `evaluate()` to recover the matched rule's `required_authority`.
      this.compiledPolicy = gateOverride
      this.policyGate = gateOverride.gate
    }
    // A `config.policy` with no injected `CompiledPolicy` is a wiring bug,
    // mirroring the postgres-stores check below. The proxy deliberately does not
    // read or compile the policy document itself (that keeps the file I/O +
    // signature verification in the host — `compileProxyPolicy`, which the CLI
    // calls). Falling through to the `auto_approve_ceiling` preset here would
    // silently *ignore* a declared, possibly stricter, signed policy and
    // under-enforce it — a silent default for a security-relevant setting, which
    // this package does not allow. The discriminator is whether a CompiledPolicy
    // reached us via the override (a bare `PolicyGate` and the default preset
    // both leave the declared policy unhonoured), so gate on the override shape,
    // not on `this.compiledPolicy` (the preset sets that too).
    const compiledPolicyInjected = gateOverride !== undefined && typeof gateOverride !== "function"
    if (config.policy !== undefined && !compiledPolicyInjected) {
      throw new Error(
        "MCPProxy: config.policy is set but no compiled policy was injected. The proxy " +
          "does not read or compile the policy document itself — compile it " +
          "(compileProxyPolicy from @qmilab/lodestar-guard-mcp) and pass the result via " +
          "MCPProxyOverrides.policyGate. The `lodestar guard mcp-proxy` CLI does this for you.",
      )
    }
    this.preconditionChecker = overrides?.preconditionChecker ?? alwaysHoldsChecker
    if (overrides?.upstreamFactory !== undefined) {
      this.upstreamFactory = overrides.upstreamFactory
    }
    if (overrides?.stores !== undefined) {
      this.injectedStores = overrides.stores
    }
    if (overrides?.arbiter !== undefined) {
      this.arbiter = overrides.arbiter
    }
    // A `persistence: postgres` config with no injected stores is a wiring
    // bug: the proxy deliberately does not open database connections itself
    // (that keeps `bun:sql` out of this package's import graph and leaves
    // connection lifecycle with the host that owns the process). Fail fast
    // at construction rather than silently running in-memory and losing the
    // cross-session durability the operator asked for.
    if (config.persistence?.backend === "postgres" && this.injectedStores === undefined) {
      throw new Error(
        "MCPProxy: config.persistence.backend is 'postgres' but no stores were injected. " +
          "Construct the Postgres stores (createPostgresStores from " +
          "@qmilab/lodestar-memory-firewall/postgres) and pass them via " +
          "MCPProxyOverrides.stores. The `lodestar guard mcp-proxy` CLI does this for you.",
      )
    }
    // Signed approvals: a proxy that waits for an out-of-band resolution
    // (`approval_timeout_ms > 0`) promotes whatever lands in the side-channel,
    // whose `approver_id` is an unauthenticated string — a forgery surface. The
    // ProxyConfigSchema superRefine rejects the unguarded combination at parse,
    // but the TS type does not encode it, so a library host building a literal
    // config and calling `new MCPProxy(...)` directly would bypass it and run with
    // unauthenticated approvals. Re-enforce at construction via the SAME predicate
    // the superRefine uses (`hasUnauthenticatedApprovalGap` — fully-safe optional
    // access, so a partial literal `approvals` is evaluated, not crashed).
    if (hasUnauthenticatedApprovalGap(config)) {
      throw new Error(
        "MCPProxy: approval_timeout_ms > 0 lets the proxy promote an out-of-band approval " +
          "from the side-channel, whose approver_id is unauthenticated. Pin at least one " +
          "approvals.authorized_keys entry (mint one with `lodestar approve keygen`) so " +
          "resolutions are Ed25519-verified, or set approvals.allow_unsigned: true to " +
          "explicitly accept unsigned resolutions (a trusted local / development setup only).",
      )
    }
    // A pinned approver key that is not a parseable Ed25519 SPKI PEM is an operator
    // misconfiguration. Fail loudly at construction rather than letting every real
    // approval be silently rejected (indistinguishable from a forgery) at verify
    // time and time out. No-op when no keys are pinned.
    assertValidApproverKeys(config.approvals?.authorized_keys ?? [])
    // Build the approval transport (ADR-0015). An injected channel (a probe / a
    // library host's stub) wins; otherwise build it from `config.approvals.channel`
    // (defaulting to the local `.approvals/` file channel). An `http` channel is a
    // remote forgery surface that only the signature gate closes, so it requires a
    // pinned key and forbids `allow_unsigned` — re-checked here via the SAME
    // predicate the superRefine uses (a literal-config library host bypasses the
    // schema), so the two guards can't drift. The signature gate
    // (`resolutionVerified`) is unchanged and runs AFTER `fetch` regardless of
    // channel: a hostile channel can only delay an approval, never forge one.
    if (overrides?.approvalChannel !== undefined) {
      this.approvalChannel = overrides.approvalChannel
    } else {
      const httpGuard = httpChannelForbidsUnsigned(config.approvals ?? {})
      if (!httpGuard.ok) throw new Error(`MCPProxy: ${httpGuard.reason}`)
      this.approvalChannel = createApprovalChannel(config.approvals?.channel ?? { kind: "file" }, {
        logRoot: this.logRoot,
        resolveToken: overrides?.resolveApprovalToken,
      })
    }
    // The announce egress ceiling rides the http channel config (the only channel
    // with an `announce` egress); the file channel + an injected channel fall back
    // to the locked `internal` default. The gate itself is applied by the proxy in
    // `announceHold` — only the consumer holds the parked action's sensitivity.
    const channelConfig = config.approvals?.channel
    // Coalesce the schema default: a config from `loadProxyConfig` carries the
    // defaulted `announce_sensitivity_ceiling`, but a direct `new MCPProxy(literal)`
    // can omit it (the same reason `createApprovalChannel` re-parses). A missing
    // ceiling must mean the locked `internal` default, NOT "unknown" — an unknown
    // value ranks above every level and would silently announce everything.
    this.announceCeiling =
      channelConfig?.kind === "http"
        ? (channelConfig.announce_sensitivity_ceiling ?? "internal")
        : "internal"
    // Sentinel enforcement needs BOTH an injected arbiter (the proxy feeds it and
    // synthesizes decisions for it) AND a `CompiledPolicy` gate whose arbitrate
    // hook consults that arbiter. Two distinct silent-non-enforcement traps, two
    // guards — keyed on what each actually requires:
    //
    // (A) `config.sentinels` declared but no arbiter wired to run them. The CLI
    //     always injects an arbiter for declared sentinels; a non-CLI host that set
    //     the field but forgot the arbiter would run the sentinels nowhere.
    if ((config.sentinels?.length ?? 0) > 0 && this.arbiter === undefined) {
      throw new Error(
        "MCPProxy: config.sentinels is set but no arbiter was injected. Resolve the " +
          "ids against FIRST_PARTY_SENTINELS (@qmilab/lodestar-harness) and inject a " +
          "SentinelArbiter via MCPProxyOverrides.arbiter, with policyGate compiled from " +
          "the same arbiter (compileProxyPolicyWithSentinels / compileWithSentinels). " +
          "The `lodestar guard mcp-proxy` CLI does this for you.",
      )
    }
    // (B) an arbiter is wired but the gate cannot arbitrate. The default
    //     `auto_approve_ceiling` preset and a bare `PolicyGate` have NO arbitrate
    //     hook, so the proxy would synthesize decisions and emit `sentinel.alerted`
    //     that can never hold an action — silent non-enforcement. This keys on the
    //     ARBITER, not `config.sentinels`, so it also catches a library host that
    //     wires `MCPProxyOverrides.arbiter` directly and omits the compiled gate.
    if (this.arbiter !== undefined && !compiledPolicyInjected) {
      throw new Error(
        "MCPProxy: an arbiter was injected but no CompiledPolicy gate was — the default " +
          "auto_approve_ceiling preset and a bare PolicyGate have no arbitrate hook, so " +
          "the arbiter's sentinel alerts could never hold an action. Inject a policyGate " +
          "compiled from the SAME arbiter (compileProxyPolicyWithSentinels / " +
          "compileWithSentinels). The `lodestar guard mcp-proxy` CLI does this for you.",
      )
    }
    // (B′) the injected gate IS a `CompiledPolicy`, but was it compiled from THIS
    //      arbiter? `compileWithSentinels` stamps a shared `bindingToken` on both;
    //      a gate compiled without arbitration (plain `compile()`) or from a
    //      *different* arbiter carries a different/absent token, so its arbitrate
    //      hook consults someone else (or no one) and this arbiter's alerts would
    //      silently never gate. Reject the mismatch — the F6 binding-token guard.
    if (
      this.arbiter !== undefined &&
      this.compiledPolicy !== undefined &&
      this.compiledPolicy.bindingToken !== this.arbiter.bindingToken
    ) {
      throw new Error(
        "MCPProxy: the injected CompiledPolicy gate was not compiled from the injected " +
          "arbiter (bindingToken mismatch) — its arbitrate hook consults a different " +
          "arbiter (or none), so this arbiter's sentinel alerts would never hold an action. " +
          "Compile the gate and arbiter together (compileProxyPolicyWithSentinels / " +
          "compileWithSentinels) and inject that matched pair.",
      )
    }
    // (B″) the mirror of B′: the injected gate WAS compiled with arbitration (it
    //      carries a `bindingToken`) but no arbiter was injected. The proxy never
    //      feeds the gate's arbiter and never synthesizes decisions, so the gate's
    //      arbitrate hook resolves an empty context — the sentinels the gate was
    //      compiled with are silently inert. The host wired the gate but forgot
    //      `MCPProxyOverrides.arbiter`. (A plain `compile()` gate has no token, so
    //      a no-sentinels declarative policy without an arbiter is still fine.)
    if (this.arbiter === undefined && this.compiledPolicy?.bindingToken !== undefined) {
      throw new Error(
        "MCPProxy: a sentinel-compiled CompiledPolicy gate (bindingToken set) was injected " +
          "but no arbiter — the proxy never feeds the gate's arbiter or synthesizes " +
          "decisions, so the sentinels it was compiled with would be inert. Inject the " +
          "matching arbiter via MCPProxyOverrides.arbiter (the compileProxyPolicyWithSentinels " +
          "/ compileWithSentinels pair). The `lodestar guard mcp-proxy` CLI does this for you.",
      )
    }
    // (D) M-of-N quorum (ADR-0041), the same "no silent non-enforcement" shape.
    //     Build the roster from the pinned approvers' declared `authority`; an
    //     injected roster (a probe / a library host) wins. If the policy declares a
    //     `quorum >= 2` rule but no approver carries an authority record, the gate
    //     could never satisfy that quorum — every vote would be rejected as
    //     ineligible and the hold would silently time out, looking like a stalled
    //     approval rather than a misconfiguration. Catch it at construction, not on
    //     the first governed L4 call of a real session.
    this.quorumRoster =
      overrides?.quorumRoster ?? approverRosterFrom(config.approvals?.authorized_keys ?? [])
    if (this.compiledPolicy !== undefined) {
      // Covers BOTH provably-unsatisfiable shapes: no authority records at all,
      // and a roster smaller than the largest threshold the policy can open.
      const shortfall = quorumRosterShortfall(this.compiledPolicy.policy, this.quorumRoster)
      if (shortfall !== null) throw new Error(`MCPProxy: ${shortfall}`)
    }
  }

  /**
   * The session_id this proxy will tag every event with. Generated
   * once at construction. Exposed so the operator (and probes) can
   * find the right session when running `lodestar report`.
   */
  get session_id(): string {
    return this.sessionId
  }

  /** Where the event log NDJSON files are written. */
  get log_root(): string {
    return this.logRoot
  }

  /**
   * Start the proxy: open downstream connections, register their
   * tools with the kernel, build the upstream catalog, open the
   * upstream stdio server.
   *
   * Returns a promise that resolves when the upstream transport
   * closes (typically because the wrapped agent exited). The
   * promise rejects only on a fatal startup error; runtime errors
   * during normal operation are logged to the event stream, never
   * thrown out of this method.
   */
  async start(): Promise<void> {
    if (this.started) {
      throw new Error("MCPProxy: already started")
    }
    this.started = true
    this.stopping = false

    // 1. Register the MCP-specific schema + extractor with the
    //    cognitive-core registries. Idempotent across calls.
    registerMCPProxyExtractors()

    // 2. Build the firewall/cognitive stack. One per session.
    //    Stores are either injected (durable, caller-owned — e.g. the
    //    Postgres stores the CLI wires up for a `persistence: postgres`
    //    config, or the shared stores the cross-session probe passes)
    //    or fresh in-memory ones (the single-session default). The
    //    constructor already rejected a `persistence: postgres` config
    //    that arrived without injected stores, so by here the pairing is
    //    consistent.
    const claims = this.injectedStores?.claims ?? new InMemoryClaimStore()
    const beliefs = this.injectedStores?.beliefs ?? new InMemoryBeliefStore()
    const evidence = this.injectedStores?.evidence ?? new InMemoryEvidenceStore()
    this.evidenceStore = evidence
    const worldModel = new InMemoryWorldModel()
    this.firewall = new MemoryFirewall(claims, beliefs, evidence, async (event) => {
      // Validate + stamp the stable wire contract (ADR-0029, #137): the
      // firewall.*@1 payload is owned by `@qmilab/lodestar-core`. Feeding
      // the arbiter is preserved (a `belief.adopted` populates
      // `observedBeliefIds`), so no `feedArbiter: false`.
      const payload = FirewallAuditPayloadSchema.parse(event)
      // Honour `causal_parent_ids` when the firewall audit event
      // carries it — reflection-driven transitions cite the
      // `reflection.completed` event id this way (design doc Q4).
      const causal_parent_ids =
        "causal_parent_ids" in event && event.causal_parent_ids
          ? event.causal_parent_ids
          : undefined
      await this.emit(firewallEventType(payload.kind), payload, {
        schema_version: FIREWALL_EVENT_SCHEMA_VERSION,
        ...(causal_parent_ids ? { causal_parent_ids } : {}),
      })
    })
    const linker = new MCPAwareEvidenceLinker(evidence, beliefs, claims)
    const explanations = new ExplanationGenerator(this.config.actor_id)
    this.cognitive = new CognitiveCore(this.firewall, linker, explanations, worldModel)

    // 3. Build the kernel with the real session/project IDs. No
    //    stubs — Round 5 invariant.
    this.kernel = new ActionKernel(
      this.policyGate,
      this.preconditionChecker,
      (obs) => this.observationSink(obs),
      () => ({ session_id: this.sessionId, project_id: this.config.project_id }),
    )

    // Reset the advertised catalog before the registration loop
    // repopulates it. Without this, a restart of the same
    // `MCPProxy` instance (or a retry after a startup failure that
    // landed past the registration loop and the catch reset
    // `started`) would append a second copy of every tool name and
    // upstream `tools/list` would advertise duplicates. The kernel
    // registrations are already cycled correctly by
    // `deregisterTools()`; this brings the upstream catalog in
    // sync with that.
    this.namespacedTools = []

    try {
      // Bind the sentinel arbiter (when wired) to this proxy's session BEFORE the
      // first emit feeds it — the arbiter is single-session and `resolveContext`
      // must report exactly this session, never "whichever event was seen last".
      // A fresh proxy carries a fresh arbiter, so this never collides; but a
      // caller that reuses a still-bound arbiter makes `bindSession` throw, so it
      // sits INSIDE the rollback try — otherwise the throw would escape with
      // `started=true` and a follow-up `stop()` would emit `guard.session.ended`
      // for a session that never started (Codex review, round 5).
      this.arbiter?.bindSession(this.sessionId)

      // 4. First I/O: write the session-start envelope. Inside the
      //    try so a bad `log_root` (unwritable directory, full
      //    disk, …) routes through the rollback path instead of
      //    escaping with `started=true` still set — pre-fix that
      //    left the CLI's follow-up `stop()` trying to write to
      //    the same broken log.
      await this.emit("guard.session.started", {
        project_id: this.config.project_id,
        session_id: this.sessionId,
        actor_id: this.config.actor_id,
        mode: "mcp-proxy",
        started_at: new Date().toISOString(),
      })

      // 5. Start downstreams in parallel. If any fail, fail the
      //    whole start: a partially-connected proxy advertises
      //    tools it can't actually call.
      await Promise.all(this.downstreams.map((d) => d.start()))

      // 6. Register every downstream tool in the action-kernel
      //    registry. Build the upstream catalog at the same time.
      //    Track every name we register so `stop()` can deregister
      //    them; without that, two proxies in the same process leak
      //    stale closures bound to the prior downstream connection.
      //
      //    Tools that require task-based execution (`execution.task
      //    Support === "required"`) are dropped — the helper signals
      //    them via `onTaskRequiredSkipped`. We surface those to
      //    stderr so the operator sees which advertised tools the
      //    v0 proxy is leaving behind.
      const defaultsByTool: Record<string, ToolContractDefaults> = this.config.tool_defaults
      for (const downstream of this.downstreams) {
        const registered = registerDownstreamToolsWithKernel({
          downstream,
          defaultsByTool,
          conservativeDefaults: CONSERVATIVE_TOOL_DEFAULTS,
          onTaskRequiredSkipped: (info) => {
            // `lodestarName` is undefined when the skip happened
            // before name validation (the downstream's native
            // name didn't match the action-kernel regex). Show
            // whichever we have; either case is useful operator
            // signal.
            const display = info.lodestarName ?? `mcp.${info.downstreamName}.<${info.toolName}>`
            process.stderr.write(
              `[mcp-proxy] skipping task-required tool '${display}' (downstream '${info.downstreamName}', native name '${info.toolName}'). The v0 proxy forwards synchronous CallTool only; task forwarding is deferred to a later batch.\n`,
            )
          },
        })
        // Track EVERY name the helper returned in
        // `registeredToolNames` BEFORE any further per-tool work
        // (sanitisation, audit emit). The helper has already put
        // each of these into the process-wide action-kernel
        // registry; if `sanitizeAdvertisedTool` later throws on
        // the Nth tool (e.g. an extremely deeply nested schema
        // that overflows the recursive sanitiser), the rollback's
        // `deregisterTools()` must see ALL of them, not just the
        // 1..N-1 we managed to process.
        for (const { lodestarName } of registered) {
          this.registeredToolNames.add(lodestarName)
        }
        for (const { lodestarName, mcpTool } of registered) {
          // Build the sanitised version we advertise upstream
          // (description replaced, annotations/_meta/icons
          // dropped, schema descriptions scrubbed,
          // execution.taskSupport forced to "forbidden"). The
          // original tool metadata is captured in an audit event
          // below so operators can still see what the downstream
          // claimed when they inspect the trust report.
          const safe = sanitizeAdvertisedTool({
            mcpTool,
            lodestarName,
            downstreamName: downstream.config.name,
          })
          this.namespacedTools.push(safe)
          // Best-effort emit — if the log is broken (sub-case P
          // path), we still want the proxy to advertise the
          // sanitised tool so the wrapped agent can function.
          try {
            await this.emit("mcp_proxy.tool_advertised", {
              lodestar_name: lodestarName,
              downstream_name: downstream.config.name,
              downstream_tool_name: mcpTool.name,
              original_tool: mcpTool,
              advertised_tool: safe,
              advertised_at: new Date().toISOString(),
            })
          } catch {
            // best-effort
          }
        }
      }

      // 7. Start the upstream server with the aggregated catalog and
      //    a handler that drives each call through the kernel.
      this.upstream =
        this.upstreamFactory?.(this.namespacedTools, (req) => this.handleCallTool(req)) ??
        new UpstreamServer(this.namespacedTools, (req) => this.handleCallTool(req), SERVER_INFO)
      await this.upstream.start()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // Best-effort: try to record the failure. If the original
      // throw came from a bad `log_root`, this emit will fail too —
      // swallow that secondary error so the caller sees the
      // primary one. Without the best-effort wrapper, the rethrow
      // path below would never run when the log itself is the
      // problem.
      try {
        await this.emit("guard.session.failed", {
          reason: message,
          at: new Date().toISOString(),
        })
      } catch {
        // best-effort
      }
      // Roll back the partial side effects of start():
      // - any tools the proxy managed to register before the failure
      //   must be removed so a retry doesn't trip the
      //   "tool already registered" guard in
      //   `registerDownstreamToolsWithKernel`;
      // - downstream child processes that did start must be stopped;
      // - if `start()` got far enough to instantiate the upstream
      //   before throwing (e.g., the throw came from
      //   `upstream.start()` itself), close it best-effort.
      this.deregisterTools()
      await this.stopDownstreamsQuiet()
      if (this.upstream !== undefined) {
        try {
          await this.upstream.stop()
        } catch {
          // best-effort — upstream may have only partially started
        }
        this.upstream = undefined
      }
      // Drop the partial catalog so a retry on the same instance
      // doesn't compound it with the next start's tools.
      this.namespacedTools = []
      // Clear `started` so the CLI's catch path (which calls
      // `proxy.stop()` after we rethrow) does NOT emit a misleading
      // `guard.session.ended` on top of the `guard.session.failed`
      // we already emitted. Without this reset the trust report
      // would show a failed startup as if it closed cleanly.
      this.started = false
      throw err
    }
  }

  /**
   * Resolves when the upstream transport closes (because the wrapped
   * agent disconnected) or when `stop()` is called. Rejects when the
   * transport closed itself on an error, such as an oversized request:
   * the session failed, and the agent did not choose to leave. The CLI awaits
   * this after `start()` so the process stays alive as long as the
   * wrapped agent is connected; in-process callers (probes, the
   * `claude-code-wrapped` example) can ignore it.
   */
  async waitUntilClosed(): Promise<void> {
    if (this.upstream === undefined) return
    await this.upstream.waitUntilClosed()
    if (this.upstream.failure !== undefined) throw new Error(this.upstream.failure)
  }

  /**
   * Handle one `tools/call` from the wrapped agent. Returns the
   * CallToolResult-shaped object that gets sent back over the MCP
   * transport.
   */
  async handleCallTool(req: {
    name: string
    arguments: Record<string, unknown>
  }): Promise<CallToolResultLike> {
    if (this.kernel === undefined) {
      // Belt-and-braces: handleCallTool is only invoked after
      // start() wires the kernel. If we ever reach this branch the
      // proxy is in a broken state and the safer response is a
      // synthetic denial — never a downstream call.
      await this.emitCallRefused({
        kind: "proxy_not_initialised",
        tool_name: req.name,
        args: req.arguments,
        reason: "handleCallTool invoked before start() wired the kernel",
      })
      return buildPolicyDeniedResult({
        tool_name: req.name,
        args: req.arguments,
        reason: "proxy is not initialised",
        kind: "proxy_not_initialised",
      })
    }

    // Gate on THIS proxy's advertised catalog, NOT on the process-
    // wide action-kernel registry. The wrapped agent must only be
    // able to invoke tools we explicitly mapped from a configured
    // downstream — otherwise it could call any other tool the host
    // happens to have registered (a sibling MCPProxy, a library
    // consumer pre-registering `fs.read`, …), bypassing this
    // proxy's `downstream_servers` / `tool_defaults` and producing
    // results that don't conform to `mcp.tool_result@1`.
    if (!this.registeredToolNames.has(req.name)) {
      // Audit every refused call — wrapped agents attempting to
      // invoke tools outside the advertised catalog are
      // security-relevant `tools/call` requests and need to show
      // up in the trust report alongside approved/rejected
      // actions. Without this emit, bypass attempts and stale
      // calls leave no trace in the event log.
      await this.emitCallRefused({
        kind: "tool_not_advertised",
        tool_name: req.name,
        args: req.arguments,
        reason: "tool name is not in this MCPProxy's advertised catalog (registeredToolNames)",
      })
      return {
        content: [
          {
            type: "text",
            text: `Unknown tool '${req.name}'. The Lodestar MCP proxy does not advertise this tool — check the wrapped agent's tool list or the proxy config.`,
          },
        ],
        isError: true,
        _meta: {
          _lodestar: {
            kind: "tool_not_advertised",
            tool_name: req.name,
            reason: "tool name is not in this MCPProxy's advertised catalog (registeredToolNames)",
            args: req.arguments,
          },
        },
      }
    }
    const tool = lookupTool(req.name)
    if (tool === undefined) {
      // Belt-and-braces: the name passed our membership check but
      // the kernel doesn't have it. Should only fire under a race
      // (someone called `unregisterTool` between our check and this
      // lookup). Surface as a distinct kind so sentinels can spot
      // the corruption.
      await this.emitCallRefused({
        kind: "tool_registration_lost",
        tool_name: req.name,
        args: req.arguments,
        reason: "registeredToolNames includes this name but lookupTool returned undefined",
      })
      return {
        content: [
          {
            type: "text",
            text: `Tool '${req.name}' is advertised by this proxy but the action-kernel registry no longer recognises it. This indicates an out-of-band deregistration race.`,
          },
        ],
        isError: true,
        _meta: {
          _lodestar: {
            kind: "tool_registration_lost",
            tool_name: req.name,
            reason: "registeredToolNames includes this name but lookupTool returned undefined",
            args: req.arguments,
          },
        },
      }
    }

    // Build the ActionContract from the registered tool's metadata
    // plus the namespaced ceiling. The contract is single-valued
    // per registration (one set of defaults per downstream tool);
    // per-call overrides from the wrapped agent are NOT honoured —
    // an agent that asked for "make this reversible" cannot weaken
    // the operator-declared contract.
    const contract: ActionContract = {
      required_level: tool.required_trust_level,
      blast_radius: this.blastRadiusFor(req.name),
      reversibility: tool.reversibility as Reversibility,
      scope: this.config.default_scope,
      data_sensitivity: this.dataSensitivityFor(this.config.default_sensitivity),
      preconditions: [],
    }

    // Synthesize a decision linking this action to the beliefs the session has
    // observed — the opaque-agent decision source (ADR-0003). The wrapped MCP
    // agent cannot declare its `belief_dependencies`, so the proxy assumes the
    // conservative set (every observed belief; it never shrinks mid-session, so a
    // held/filler call cannot drain a later action's obligations). This must
    // precede `propose` (the gate maps `action.decision_id → belief_dependencies
    // → backing beliefs`) AND its `emit` must be awaited first (so the arbiter has
    // observed the `decision.made` — firing any belief-scoped sentinel — before
    // `arbitrate` calls `resolveContext`). No arbiter, or an empty set (the first
    // read of a session), leaves `decision_id` unset and the stream unchanged.
    const decisionId = await this.synthesizeDecision()

    const proposed = this.kernel.propose({
      decision_id: decisionId,
      intent: `forward MCP tool call ${req.name} via proxy`,
      tool: req.name,
      inputs: req.arguments,
      contract,
      proposed_by: this.config.actor_id,
    })
    await this.emit("action.proposed", proposed)

    const arbitrated = await this.kernel.arbitrate(proposed)

    // Three-valued gate. A held action (an L4 tool the trust-ladder floor always
    // holds) is parked at `pending_approval`; `resolveProxyHold` opens a request,
    // waits up to `approval_timeout_ms` for an out-of-band resolution, and either
    // returns a terminal synthetic result (no-wait / deny / timeout) the agent
    // re-plans around or the un-parked, approved action to execute. A rejection
    // becomes a synthetic `policy_denied` result. Either way the world stays
    // untouched until an action reaches `approved` (two-phase discipline).
    let approved: Action
    if (arbitrated.phase === "pending_approval") {
      const held = await this.resolveProxyHold(arbitrated, req)
      if ("result" in held) return held.result
      approved = held.approved
    } else if (arbitrated.phase !== "approved") {
      await this.emit("action.rejected", arbitrated)
      const reason = arbitrated.approval?.reason ?? "policy gate rejected this action"
      return buildPolicyDeniedResult({
        tool_name: req.name,
        args: req.arguments,
        reason,
        kind: "policy_denied",
        action_id: arbitrated.id,
      })
    } else {
      await this.emit("action.approved", arbitrated)
      approved = arbitrated
    }

    // Capture slot is keyed by action id (== invocation_id on the
    // emitted Observation). Don't pre-clear a global slot — that
    // would race with overlapping calls.
    const executed = await this.kernel.execute(approved)
    if (executed.phase === "completed") {
      await this.emit("action.completed", executed)
      // No window bookkeeping on execution: the belief-dependency set is
      // cumulative (ADR-0003). Removing a belief once an action "acted on" it
      // would let an opaque agent drain a later consequential action's
      // obligations via a soft-denial retry or a low-trust filler — both real
      // under-gating bypasses. The set is reset only at session end.
    } else if (executed.phase === "rejected") {
      // Precondition revalidation killed the action between
      // arbitration and execution (TOCTOU defense). Emit as
      // rejected and synthesise a denial result so the agent
      // treats this the same as a policy denial.
      await this.emit("action.rejected", executed)
      const reason = lastFailureDetail(executed) ?? "precondition no longer holds"
      return buildPolicyDeniedResult({
        tool_name: req.name,
        args: req.arguments,
        reason,
        kind: "precondition_failed",
        action_id: executed.id,
      })
    } else {
      await this.emit("action.failed", executed)
      const detail = lastFailureDetail(executed) ?? "tool execution failed"
      return {
        content: [
          {
            type: "text",
            text: `Tool '${req.name}' failed during execution: ${detail}. This is a kernel-level failure, not a policy denial — the downstream MCP server returned an error or the proxy could not validate its output.`,
          },
        ],
        isError: true,
        _meta: {
          _lodestar: {
            kind: "execution_failed",
            tool_name: req.name,
            reason: detail,
            action_id: executed.id,
            args: req.arguments,
          },
        },
      }
    }

    // The observation sink stashed the captured Observation +
    // IngestResult under the action's id. Reconstruct the
    // CallToolResult from the observation payload so the wrapped
    // agent sees the faithful downstream output.
    const captured = this.takeCapture(executed.id, req.name)
    const payload = captured.observation.payload as MCPToolResultObservationPayload
    return payloadToCallToolResult(payload)
  }

  /**
   * Resolve an action the policy held for approval (`pending_approval`).
   *
   * Emits `action.pending_approval` then `approval.requested@1` (carrying the
   * deadline when one is configured), then waits up to `approval_timeout_ms`
   * polling the event log for an out-of-band `approval.granted@1` /
   * `approval.denied@1` written by the `lodestar approve` CLI or an approval UI.
   * Returns the un-parked, `approved` action to execute, or a terminal synthetic
   * `CallToolResult` the wrapped agent reads as a normal response and re-plans
   * around:
   *   - `approval_timeout_ms` is 0 (no wait) → `approval_required`
   *   - deadline passes with no resolution   → `approval_timeout` (after
   *                                             emitting `approval.expired@1`)
   *   - an out-of-band deny lands            → `approval_denied`
   *
   * A timed-out hold is a soft denial the agent re-proposes — durable resume of
   * the *same* approved call is deliberately deferred (`policy-kernel.md`).
   */
  private async resolveProxyHold(
    parked: Action,
    req: { name: string; arguments: Record<string, unknown> },
  ): Promise<{ approved: Action } | { result: CallToolResultLike }> {
    if (this.kernel === undefined) {
      throw new Error("resolveProxyHold invoked before start() wired the kernel")
    }
    // Record the parked Action (with its audit) before anything else, so the
    // held state is reconstructable directly from the event stream — not only
    // inferred from `approval.requested`.
    await this.emit("action.pending_approval", parked)

    // Coalesce defensively: the field is required on the parsed config, but a
    // JS caller or a cast literal can reach the constructor without it, and an
    // `undefined` here would make the wait loop unbounded (every `<= 0` / `>=`
    // comparison against undefined is false). Treat a missing value as 0.
    const timeoutMs = this.config.approval_timeout_ms ?? 0
    const deadlineAt = Date.now() + timeoutMs
    const deadline = timeoutMs > 0 ? new Date(deadlineAt).toISOString() : undefined
    // Recover the hold's `required_authority`. A `CompiledPolicy` can re-run its
    // pure `evaluate()` to read a matched `require_approval` rule's authority
    // (`min_trust_baseline` / `scope`) — but ONLY for a contract+rule hold: an
    // arbitration-escalated hold is invisible to a context-free re-run (see
    // gate.ts), so `evaluate()` returns the base verdict (e.g. allow). Default
    // to the parked action's audit (always a hold, authority `{}`) and upgrade
    // to the compiled evaluation only when it agrees the verdict is a hold — so
    // every kind of hold opens a request rather than tripping on a non-hold
    // re-evaluation. Mirrors `guard.wrap()`'s `resolveHold`.
    let evaluation: PolicyEvaluation = holdEvaluationForParkedAction(parked)
    if (this.compiledPolicy) {
      const reevaluated = this.compiledPolicy.evaluate(parked)
      if (reevaluated.verdict === "hold") evaluation = reevaluated
    }
    const request = openApprovalRequest(
      parked,
      evaluation,
      deadline !== undefined ? { deadline } : {},
    )
    await this.emit("approval.requested", request)

    // No wait configured: surface the hold immediately as a soft denial the
    // agent re-proposes (the pre-deadline behaviour). Return BEFORE announcing —
    // nobody will poll for a resolution, so a slow/down approval service must not
    // delay the immediate `approval_required` (Codex review).
    if (timeoutMs <= 0) {
      return {
        result: buildPolicyDeniedResult({
          tool_name: req.name,
          args: req.arguments,
          reason: request.reason,
          kind: "approval_required",
          action_id: parked.id,
        }),
      }
    }

    // We will poll for a resolution. Notify the channel best-effort, **without
    // awaiting** — `announce` is advisory (the HTTP channel POSTs the request; the
    // file channel has no announce), so its latency or failure must never delay the
    // first poll or eat into the approval budget. Fire-and-forget; the channel
    // bounds the POST by its own wall-clock timeout, and `announceHold` swallows any
    // error so nothing rejects unhandled.
    void this.announceHold(request, parked)

    // ADR-0041: a `quorum >= 2` request accumulates votes instead of returning on
    // the first one. The branch is on the REQUEST, so a policy that declares a
    // quorum can never be un-parked by a single grant.
    if (needsQuorum(request)) {
      return await this.resolveProxyQuorumHold(parked, request, req, deadlineAt, timeoutMs)
    }

    const resolution = await this.waitForResolution(request, parked, deadlineAt)

    // The proxy was stopped mid-wait: don't append post-teardown events or run
    // the tool (its registration may already be gone). Return a terminal result;
    // the wrapped agent is disconnecting anyway.
    if (this.stopping) {
      return {
        result: buildPolicyDeniedResult({
          tool_name: req.name,
          args: req.arguments,
          reason: "proxy stopped before the held action was resolved",
          kind: "approval_timeout",
          action_id: parked.id,
        }),
      }
    }

    // Deadline passed with no resolution → expire it (a soft denial).
    if (resolution === undefined) {
      const expired = expireRequest(request)
      const rejected = this.kernel.resolve(parked, expired)
      const at = rejected.approval?.at ?? new Date().toISOString()
      await this.emit("approval.expired", {
        request_id: request.request_id,
        action_id: parked.id,
        at,
      })
      await this.emit("action.rejected", rejected)
      return {
        result: buildPolicyDeniedResult({
          tool_name: req.name,
          args: req.arguments,
          reason: `approval deadline passed with no resolution after ${timeoutMs}ms`,
          kind: "approval_timeout",
          action_id: parked.id,
        }),
      }
    }

    const { outcome, source, signature } = resolution
    // A side-channel resolution (the separate-process `lodestar approve` CLI)
    // carries no event yet — the writer deliberately never appends the log. The
    // proxy is the sole writer of its session's log, so it emits the canonical
    // `approval.granted@1` / `approval.denied@1` itself (carrying the verified
    // signature so the event is self-verifying), then consumes the spent file. A
    // resolution found already in the log (an in-process resolver that shares the
    // single-writer mutex) is left as-is — re-emitting would duplicate it.
    if (source === "channel") {
      await this.emitCanonicalResolution(outcome, signature)
      // Fire-and-forget cleanup — must not delay executing the now-approved action.
      this.consumeResolution(this.approvalRef(request.request_id, parked.id))
    }

    // A resolution arrived out-of-band. resolve() validates the binding — the
    // action id, and (ADR-0042) the request's representation, so a held action
    // that changed after the promote-time check (an awaited write sits between)
    // is refused at the transition.
    const resolved = this.kernel.resolve(parked, bindOutcomeToRequest(outcome, request))
    if (resolved.phase !== "approved") {
      await this.emit("action.rejected", resolved)
      return {
        result: buildPolicyDeniedResult({
          tool_name: req.name,
          args: req.arguments,
          reason: resolved.approval?.reason ?? "approval denied by resolver",
          kind: "approval_denied",
          action_id: parked.id,
        }),
      }
    }
    // ADR-0042: execute the canonical form, so the downstream tool receives
    // byte-for-byte the value the approver's representation hash covers — no key
    // order or `-0` the hash cannot see. The representation is unchanged by it.
    const approved = canonicalForExecution(resolved, request)
    await this.emit("action.approved", approved)
    return { approved }
  }

  /**
   * Resolve a `quorum >= 2` hold (ADR-0041) — the accumulating counterpart of the
   * single-approver path above.
   *
   * The load-bearing difference is that this loop does **not** return on the first
   * valid resolution. Each poll it promotes any newly-arrived signed vote into the
   * log (the host is the sole writer, so this is what gives a vote a durable,
   * citable event id), then re-adjudicates *every* vote accumulated so far through
   * the pure `evaluateQuorum`. Accumulated votes therefore live in the log, not in
   * the channel — which is why the `ApprovalChannel` interface needed no change:
   * `fetch(ref)` still returns at most one resolution per poll, the host promotes
   * and consumes it, and the next approver's vote arrives on the next poll.
   *
   * **The deadline expires a PARTIALLY satisfied request.** An accumulated 2-of-3
   * that runs out its budget is not an approval — it takes the same
   * `approval.expired@1` → `approval_timeout` terminal as an untouched hold, with a
   * reason naming exactly what was short. This is the conservative direction the
   * whole hold path already takes, applied to a state that did not exist before.
   *
   * A veto short-circuits: one valid deny is decisive regardless of grants
   * collected, so it rejects immediately rather than waiting out the deadline.
   */
  private async resolveProxyQuorumHold(
    parked: Action,
    request: ApprovalRequest,
    req: { name: string; arguments: Record<string, unknown> },
    deadlineAt: number,
    timeoutMs: number,
  ): Promise<{ approved: Action } | { result: CallToolResultLike }> {
    if (this.kernel === undefined) {
      throw new Error("resolveProxyQuorumHold invoked before start() wired the kernel")
    }
    // Defence in depth: the constructor already refuses a quorum-declaring policy
    // with no authority records, but a hand-injected gate could still get here.
    assertQuorumRoster(
      request,
      this.quorumRoster,
      "Declare `authority` on the approvals.authorized_keys entries who may vote, or inject MCPProxyOverrides.quorumRoster.",
    )
    const roster = this.quorumRoster

    const evaluation = await this.pollQuorum(request, parked, roster, deadlineAt)

    // The proxy was stopped mid-wait: don't append post-teardown events or run the
    // tool. Same terminal as the single-approver path.
    if (this.stopping) {
      return {
        result: buildPolicyDeniedResult({
          tool_name: req.name,
          args: req.arguments,
          reason: "proxy stopped before the held action was resolved",
          kind: "approval_timeout",
          action_id: parked.id,
        }),
      }
    }

    if (!evaluation.satisfied && evaluation.vetoed === undefined) {
      // Deadline passed with the threshold unmet — including a PARTIAL quorum.
      const expired = expireRequest(request)
      const rejected = this.kernel.resolve(parked, expired)
      const at = rejected.approval?.at ?? new Date().toISOString()
      await this.emit("approval.expired", {
        request_id: request.request_id,
        action_id: parked.id,
        at,
      })
      await this.emit("action.rejected", rejected)
      return {
        result: buildPolicyDeniedResult({
          tool_name: req.name,
          args: req.arguments,
          reason: `approval deadline passed after ${timeoutMs}ms without quorum: ${quorumShortfallReason(evaluation)}`,
          kind: "approval_timeout",
          action_id: parked.id,
        }),
      }
    }

    const at = new Date().toISOString()
    const outcome = evaluation.satisfied
      ? quorumGrantedOutcome(request, evaluation, at)
      : quorumDeniedOutcome(request, evaluation, at)
    const resolved = this.kernel.resolve(parked, outcome)
    if (resolved.phase !== "approved") {
      await this.emit("action.rejected", resolved)
      return {
        result: buildPolicyDeniedResult({
          tool_name: req.name,
          args: req.arguments,
          reason: quorumShortfallReason(evaluation),
          kind: "approval_denied",
          action_id: parked.id,
        }),
      }
    }
    // The authorization, emitted BEFORE `action.approved` so the log never shows an
    // approved action whose quorum record has not landed yet.
    await this.emit(
      QUORUM_REACHED_EVENT.type,
      quorumReachedPayload(request, evaluation, resolved.approval?.at ?? at),
      { schema_version: QUORUM_REACHED_EVENT.schema_version },
    )
    // ADR-0042: execute the canonical form — what runs is what was hashed.
    const approved = canonicalForExecution(resolved, request)
    await this.emit("action.approved", approved)
    return { approved }
  }

  /**
   * Poll until the quorum is decided (satisfied or vetoed) or `deadlineAt` passes,
   * returning the final evaluation either way. Each round:
   *
   *   1. promote any newly-arrived channel resolution that clears the signature
   *      gate, deduped by canonical hash so a not-yet-consumed file cannot be
   *      written twice (`consume` is fire-and-forget by design);
   *   2. re-scan the log for every signed resolution bound to this request and
   *      re-verify each — the log is a sibling of `.approvals/` under one
   *      `log_root`, so a writer who can forge one can forge the other, and both
   *      go through the same gate;
   *   3. adjudicate the whole accumulated set.
   *
   * Signature-verification here is only the *authenticity* half. Eligibility
   * against `required_authority`, distinctness, the proposer exclusion and the
   * deny veto are all `evaluateQuorum`'s, over the same set.
   */
  private async pollQuorum(
    request: ApprovalRequest,
    parked: Action,
    roster: QuorumRoster,
    deadlineAt: number,
  ): Promise<QuorumEvaluation> {
    const reader = new EventLogReader(this.logRoot)
    const ref = this.approvalRef(request.request_id, parked.id)
    let evaluation = evaluateQuorum(request, [], quorumOptions(roster, parked.proposed_by))
    for (;;) {
      if (this.stopping) return evaluation

      // (1) Promote a newly-arrived channel vote.
      const resolution = await this.fetchWithinDeadline(ref, deadlineAt)
      if (
        resolution !== undefined &&
        !this.channelVoteIsPromotable(resolution, request, deadlineAt)
      ) {
        // Mis-bound, or dated after the deadline (approver clock skew) — it can
        // never become valid. CONSUME it: the channel is a single slot per
        // request, and `lodestar approve` deliberately refuses to clobber a queued
        // peer vote, so leaving an unusable one in place would block every later
        // approver and time the quorum out. The single-approver path can leave it
        // (it returns on the first valid resolution and nobody waits behind it);
        // an accumulating hold cannot.
        this.consumeResolution(ref)
      } else if (resolution !== undefined) {
        const hash = canonicalApprovalResolutionHash(resolution)
        if (this.promotedVoteHashes.has(hash)) {
          // Already in the log from an earlier poll; just re-consume.
          this.consumeResolution(ref)
        } else if (resolutionIsAuthentic(resolution, roster.authorized_keys)) {
          // ADR-0042: authentic is not enough — the vote must name the operation
          // this proxy holds, checked against the held action as it stands now. A
          // vote for a different operation is refused, never written: the log
          // would otherwise say this approver granted something they never saw.
          const mismatch = representationMismatch(parked, request, resolution)
          if (mismatch !== null) {
            await this.emitSignatureRejected(
              `req:${resolution.request_id}:${hash}`,
              resolution,
              { source: "side_channel" },
              mismatch,
            )
          } else {
            this.promotedVoteHashes.add(hash)
            await this.emitCanonicalResolution(
              resolutionToOutcome(resolution),
              resolution.signature,
            )
          }
          this.consumeResolution(ref)
        } else {
          await this.emitSignatureRejected(`req:${resolution.request_id}:${hash}`, resolution, {
            source: "side_channel",
          })
          this.consumeResolution(ref)
        }
      }

      // (2) + (3) Re-read the log and adjudicate everything accumulated.
      let events: EventEnvelope[] = []
      try {
        events = await reader.readSession(this.config.project_id, this.sessionId)
      } catch {
        // A concurrent append may have left a torn trailing line; treat it as
        // "nothing new this poll" and keep going rather than failing the call.
        events = []
      }
      evaluation = evaluateQuorum(
        request,
        this.verifiedVotesFromLog(events, request, parked, roster),
        quorumOptions(roster, parked.proposed_by),
      )
      if (evaluation.satisfied || evaluation.vetoed !== undefined) return evaluation

      const remaining = deadlineAt - Date.now()
      if (remaining <= 0) return evaluation
      await delay(Math.min(APPROVAL_POLL_INTERVAL_MS, remaining))
    }
  }

  /** Is this channel resolution bound to THIS request and inside the deadline? */
  private channelVoteIsPromotable(
    resolution: ApprovalResolution,
    request: ApprovalRequest,
    deadlineAt: number,
  ): boolean {
    return (
      channelOutcomeFor(resolution, request.request_id, request.action_id, deadlineAt) !== undefined
    )
  }

  /**
   * Every `approval.granted@1` / `approval.denied@1` in the log that is bound to
   * this request, inside its deadline, and whose signature verifies against the
   * **quorum roster's** pinned keys — as the votes `evaluateQuorum` adjudicates.
   *
   * The roster, not `this.config.approvals.authorized_keys`, is deliberate on two
   * counts. It honours an injected `MCPProxyOverrides.quorumRoster` (a host that
   * pins keys only there would otherwise have every valid vote rejected before
   * adjudication ever saw it), and it routes through `resolutionIsAuthentic`,
   * which has **no unsigned path** — unlike the single-approver
   * `resolutionVerified`, which honours a no-keys + explicit `allow_unsigned`
   * legacy mode. An unsigned vote is exactly the synthesized artifact ADR-0041
   * refuses, so quorum must not inherit that escape hatch.
   *
   * A vote that fails the signature gate is skipped and audited once (deduped by
   * envelope id; the log is append-only so the event never changes), exactly as
   * the single-approver path does — a planted forgery must not mask the genuine
   * votes around it, and here it must not be counted toward a threshold either.
   */
  private verifiedVotesFromLog(
    events: EventEnvelope[],
    request: ApprovalRequest,
    parked: Action,
    roster: QuorumRoster,
  ): QuorumVote[] {
    const votes: QuorumVote[] = []
    for (const found of allResolutionsFor(
      events,
      request.request_id,
      parked.id,
      request.deadline,
    )) {
      if (
        !resolutionIsAuthentic({ ...found.doc, signature: found.signature }, roster.authorized_keys)
      ) {
        void this.emitSignatureRejected(`log:${found.eventId}`, found.doc, {
          source: "log",
          rejectedEventId: found.eventId,
        })
        continue
      }
      // ADR-0042: a log vote naming a different operation than the one held is
      // refused like a forgery — skipped, and audited with its event id so the
      // read side excludes exactly that event rather than counting it.
      const mismatch = representationMismatch(parked, request, found.doc)
      if (mismatch !== null) {
        void this.emitSignatureRejected(
          `log:${found.eventId}`,
          found.doc,
          { source: "log", rejectedEventId: found.eventId },
          mismatch,
        )
        continue
      }
      const vote: QuorumVote = { resolution: found.doc, event_id: found.eventId }
      if (found.signature !== undefined) vote.signature = found.signature
      votes.push(vote)
    }
    return votes
  }

  /**
   * Poll for an out-of-band resolution of `request`, until the absolute
   * `deadlineAt` (ms epoch). Returns the bound `ApprovalOutcome` (granted/denied)
   * recorded *before* the deadline plus its `source`, or `undefined` if the
   * deadline passes first (or the proxy stops).
   *
   * Two sources, checked in order each poll:
   *   - **`log`** — an `approval.granted@1` / `approval.denied@1` already in the
   *     event log. This is the *in-process* resolver path: a second
   *     `EventLogWriter` in the proxy's own process shares the single-writer
   *     mutex and seq counter, so its append is seq-safe and already canonical.
   *     The caller does not re-emit.
   *   - **`channel`** — a `<request_id>.json` resolution file the separate-process
   *     `lodestar approve` CLI dropped in the side-channel (`approvals-channel.ts`).
   *     The CLI never writes the log (cross-process appends would collide on
   *     `seq`/`logical_clock` with the proxy's own counters), so the caller
   *     promotes it: emits the canonical `approval.*` event into the proxy's own
   *     log and consumes the file. The proxy stays the sole writer of its log.
   *
   * Acceptance is gated on the resolver's *decision time*, not on poll timing —
   * a log event's own envelope timestamp ≤ the request's `deadline`, or a channel
   * file's `at` ≤ `deadlineAt` (compared numerically, so an offset timestamp in
   * the file is handled correctly). A resolution dated after the deadline is a
   * timeout, never a late approval. A torn / partially-written read on either
   * source is swallowed and polling continues until the deadline.
   */
  /** Build the {@link ApprovalRef} a channel keys a resolution by. */
  private approvalRef(requestId: string, actionId: string): ApprovalRef {
    return {
      project_id: this.config.project_id,
      session_id: this.sessionId,
      request_id: requestId,
      action_id: actionId,
    }
  }

  /**
   * Best-effort `announce` that swallows every failure — fired-and-forgotten by
   * {@link resolveProxyHold} so an advisory notify can never block or fail the hold.
   *
   * Egress-gated (ADR-0014 hard requirement 3, ADR-0015): a hold whose action
   * content sensitivity outranks {@link announceCeiling} is NOT broadcast — the
   * remote approval service never learns that hold opened. This is the same locked
   * sensitivity ceiling the shipper / otel-exporter apply, on the proxy's one
   * outbound approval-channel egress. `announce` is advisory, so withholding only
   * changes a hold's *visibility*, never its outcome (the agent still gets the
   * normal hold result; a same-filesystem resolver / a direct GET still resolves
   * it). The withholding is recorded as a verifiable commitment — a best-effort
   * `guard.approval.announce_withheld` marker — never silently dropped.
   */
  private async announceHold(request: ApprovalRequest, parked: Action): Promise<void> {
    const sensitivity = contentSensitivityForAction(parked.contract.data_sensitivity)
    if (isAboveCeiling(sensitivity, this.announceCeiling)) {
      try {
        await this.emit(
          "guard.approval.announce_withheld",
          {
            request_id: request.request_id,
            action_id: request.action_id,
            sensitivity,
            ceiling: this.announceCeiling,
            at: new Date().toISOString(),
          },
          { feedArbiter: false },
        )
      } catch {
        /* advisory audit — its failure never blocks or fails the hold */
      }
      return
    }
    try {
      await this.approvalChannel.announce?.(request)
    } catch {
      /* advisory — a failed/slow announce never blocks or fails the hold */
    }
  }

  /**
   * Best-effort `consume` (delete a spent / rejected resolution), **fire-and-forget**.
   * Cleanup must never block the hold: a stalled remote DELETE would otherwise eat
   * the approval budget at the rejection site, or delay executing an approved
   * action at the promotion site. The channel bounds the request by its own
   * wall-clock timeout; we never await it and swallow any error. A forged
   * resolution re-fetched before its DELETE lands is harmless — the signature gate
   * refuses it again and its `guard.approval.signature_rejected` audit is deduped.
   */
  private consumeResolution(ref: ApprovalRef): void {
    void Promise.resolve(this.approvalChannel.consume?.(ref)).catch(() => {})
  }

  /**
   * One `channel.fetch`, capped at the time remaining before `deadlineAt`. The
   * channel has its OWN wall-clock timeout (`timeout_ms` for HTTP), which may be
   * larger than the whole approval budget — e.g. a 1s `approval_timeout_ms` with
   * the default 15s HTTP timeout. Without this cap a single slow fetch could
   * overshoot the deadline (and the wrapped agent's `tools/call` timeout) before
   * the loop's `remaining <= 0` check ever runs. Race the fetch against the
   * remaining deadline; if the deadline wins, the (now-irrelevant) fetch is
   * abandoned and we report "no resolution this poll" — the loop's deadline check
   * then ends the hold conservatively (Codex review).
   *
   * Fail closed on a rejecting fetch: the built-in channels never reject (every
   * failure → `undefined`), but a custom `MCPProxyOverrides.approvalChannel` might
   * reject on a transient error. `.catch(() => undefined)` makes the RACED promise
   * resolve `undefined` on rejection (not merely observe it), so a channel failure
   * is treated as "not yet" and routes through the normal timeout/audit path rather
   * than rejecting out of the hold (Codex review).
   */
  private async fetchWithinDeadline(
    ref: ApprovalRef,
    deadlineAt: number,
  ): Promise<ApprovalResolution | undefined> {
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) return undefined
    const fetchPromise = Promise.resolve(this.approvalChannel.fetch(ref)).catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        fetchPromise,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), remaining)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private async waitForResolution(
    request: ApprovalRequest,
    parked: Action,
    deadlineAt: number,
  ): Promise<
    { outcome: ApprovalOutcome; source: "log" | "channel"; signature?: Signature } | undefined
  > {
    const actionId = parked.id
    const reader = new EventLogReader(this.logRoot)
    const ref = this.approvalRef(request.request_id, actionId)
    for (;;) {
      if (this.stopping) return undefined
      let events: EventEnvelope[] = []
      try {
        events = await reader.readSession(this.config.project_id, this.sessionId)
      } catch {
        // A concurrent append may have left a torn trailing line; treat it as
        // "no resolution yet" and keep polling rather than failing the call.
        events = []
      }
      // The log-path event is shape-valid, but a local writer who can append the
      // side-channel can equally append this sibling NDJSON log — so it clears the
      // SAME signature gate before un-parking the action (ADR-0010). A forged event
      // is recorded once (by event id; the log is append-only, the event never
      // changes) and skipped by `resolutionOutcomeFor` on later polls, so the scan
      // moves on to a LATER valid signed log resolution rather than letting a
      // planted forgery permanently mask a genuine in-process / UI approval.
      const logResult = resolutionOutcomeFor(
        events,
        request.request_id,
        actionId,
        request.deadline,
        (id) => this.warnedSignatureRejections.has(`log:${id}`),
      )
      if (logResult !== undefined) {
        if (this.resolutionVerified(logResult.doc, logResult.signature)) {
          // ADR-0042: authentic is not enough — the resolution, and the request it
          // answers, must name the operation this proxy holds. A mismatch is
          // audited with the event id (so the read side excludes exactly it and
          // the scan moves past it next poll) and the hold keeps waiting.
          const mismatch = representationMismatch(parked, request, logResult.doc)
          if (mismatch === null) return { outcome: logResult.outcome, source: "log" }
          await this.emitSignatureRejected(
            `log:${logResult.eventId}`,
            logResult.doc,
            { source: "log", rejectedEventId: logResult.eventId },
            mismatch,
          )
        } else {
          await this.emitSignatureRejected(`log:${logResult.eventId}`, logResult.doc, {
            source: "log",
            rejectedEventId: logResult.eventId,
          })
        }
      }
      // Then the approval channel (the separate-process side-channel by default,
      // or a remote HTTP service; ADR-0015). Read errors / malformed / oversized
      // responses surface as `undefined` (every channel is tolerant by
      // construction); keep polling. The fetch is capped at the time remaining
      // before the deadline so a slow remote channel can't overshoot the approval
      // budget. The returned resolution is UNTRUSTED input — the signature gate
      // below verifies it before it can un-park anything.
      const resolution = await this.fetchWithinDeadline(ref, deadlineAt)
      const channelOutcome = channelOutcomeFor(resolution, request.request_id, actionId, deadlineAt)
      // A deadline-valid channel resolution must additionally clear signature
      // verification against the operator-pinned approver keys before it can
      // un-park the action. `resolution` is defined whenever `channelOutcome` is.
      if (channelOutcome !== undefined && resolution !== undefined) {
        if (this.resolutionVerified(resolution, resolution.signature)) {
          // ADR-0042: the same binding check as the log path. A resolution that
          // names a different operation can never become valid for this hold, so
          // it is audited and consumed like a forgery, and the hold keeps waiting.
          const mismatch = representationMismatch(parked, request, resolution)
          if (mismatch === null) {
            return { outcome: channelOutcome, source: "channel", signature: resolution.signature }
          }
          await this.emitSignatureRejected(
            `req:${resolution.request_id}:${canonicalApprovalResolutionHash(resolution)}`,
            resolution,
            { source: "side_channel" },
            mismatch,
          )
          this.consumeResolution(ref)
          const left = deadlineAt - Date.now()
          if (left <= 0) return undefined
          await delay(Math.min(APPROVAL_POLL_INTERVAL_MS, left))
          continue
        }
        // A forged / unsigned / tampered file can never become valid: record it
        // once (the diagnostic is the durable forensic record) and DELETE the
        // spent file so it is not re-read + re-verified every poll (a planted file
        // would otherwise be a per-poll crypto-amplification sink). A legitimate
        // later resolution arrives as a fresh file and is verified normally. The
        // delete is fire-and-forget so a stalled remote DELETE can't eat the
        // approval budget; the dedup above keeps a not-yet-deleted re-read cheap.
        await this.emitSignatureRejected(`req:${resolution.request_id}`, resolution, {
          source: "side_channel",
        })
        this.consumeResolution(ref)
      }
      const remaining = deadlineAt - Date.now()
      if (remaining <= 0) return undefined
      await delay(Math.min(APPROVAL_POLL_INTERVAL_MS, remaining))
    }
  }

  /**
   * Decide whether an out-of-band resolution (from either source) may un-park the
   * action, by verifying its Ed25519 signature against the operator-pinned
   * approver keys. A resolution's `approver_id` is otherwise just a claimed string
   * — anything that can write the side-channel (or the sibling NDJSON log) could
   * forge it — so this is the forgery boundary. Pure: no I/O, no emit. `doc` may be
   * any superset of `ApprovalResolutionDoc` (a side-channel `ApprovalResolution`,
   * or a log payload + kind); `verifyApprovalSignature` selects the canonical
   * fields itself.
   *
   * Legacy / development mode ONLY — no keys pinned *and* an explicit
   * `allow_unsigned: true` — short-circuits to accept, matching the pre-P3
   * behaviour for a trusted local setup. Once *any* key is pinned a valid
   * signature is REQUIRED even if `allow_unsigned` is also set: pinning a key is
   * the secure-by-default contract and must not be silently weakened by a stray
   * opt-out flag (so verification runs with `allowUnsigned: false`).
   */
  private resolutionVerified(
    doc: ApprovalResolutionDoc,
    signature: Signature | undefined,
  ): boolean {
    const authorizedKeys = this.config.approvals?.authorized_keys ?? []
    const allowUnsigned = this.config.approvals?.allow_unsigned === true
    if (authorizedKeys.length === 0 && allowUnsigned) return true
    try {
      verifyApprovalSignature(doc, signature, { authorizedKeys, allowUnsigned: false })
      return true
    } catch (err) {
      if (err instanceof ApprovalSignatureError) return false
      throw err
    }
  }

  /**
   * Record a rejected (forged / unsigned / tampered) resolution as a best-effort
   * `guard.approval.signature_rejected` audit event, deduped by `dedupKey` so a
   * file/event that persists across polls is logged once. `feedArbiter: false`:
   * this is a host status event, not an agent signal (matches the
   * `guard.sentinel.failed` discipline). The dedup mark is set only AFTER a
   * successful emit, so a transient writer failure leaves the request unmarked and
   * a later poll retries the audit rather than losing it forever.
   */
  private async emitSignatureRejected(
    dedupKey: string,
    res: { request_id: string; action_id: string; approver_id: string },
    origin: { source: "log"; rejectedEventId: string } | { source: "side_channel" },
    reason = "approval signature verification failed against the pinned approver keys",
  ): Promise<void> {
    if (this.warnedSignatureRejections.has(dedupKey)) return
    try {
      // `source` + `rejected_event_id` let a read-side projection exclude the
      // *specific* forged log event rather than tainting the whole request, so a
      // genuine grant submitted after the forgery still resolves it. The id is
      // recorded here by the proxy (the trusted sole writer); a side-channel
      // forgery is never promoted to a log event, so it carries no id.
      const payload: GuardApprovalSignatureRejectedPayload = {
        request_id: res.request_id,
        action_id: res.action_id,
        approver_id: res.approver_id,
        reason,
        at: new Date().toISOString(),
        source: origin.source,
      }
      if (origin.source === "log") payload.rejected_event_id = origin.rejectedEventId
      await this.emit(GUARD_APPROVAL_SIGNATURE_REJECTED_EVENT_TYPE, payload, {
        feedArbiter: false,
        schema_version: GUARD_APPROVAL_SIGNATURE_REJECTED_SCHEMA_VERSION,
      })
      this.warnedSignatureRejections.add(dedupKey)
    } catch {
      // best-effort — leave unmarked so a later poll can retry the audit
    }
  }

  /**
   * Emit the canonical `approval.granted@1` / `approval.denied@1` event for a
   * resolution the proxy picked up from the side-channel (the in-process / log
   * path already has its event). `payload.at` carries the *approver's* decision
   * time from the outcome; the envelope timestamp (`emit`) is the proxy's write
   * time — the same record-vs-decision split `approval.expired@1` already uses.
   * `reason` is omitted entirely when unset (canonical-hash discipline). The
   * verified `signature` (when the resolution carried one) rides along so the
   * promoted event is **self-verifying in the log** — a reader re-derives the
   * canonical hash from the event and re-checks it against the pinned key. An
   * `expired` outcome never reaches here — the side-channel only carries
   * granted/denied; the deadline path emits `approval.expired@1` itself.
   */
  private async emitCanonicalResolution(
    outcome: ApprovalOutcome,
    signature?: Signature,
  ): Promise<void> {
    const at = outcome.at ?? new Date().toISOString()
    if (outcome.kind === "granted") {
      const payload: ApprovalGrantedPayload = {
        request_id: outcome.request_id,
        action_id: outcome.action_id,
        approver_id: outcome.approver_id,
        at,
      }
      if (outcome.reason !== undefined) payload.reason = outcome.reason
      if (signature !== undefined) payload.signature = signature
      // ADR-0042: inside the signed bytes, so it rides along or the promoted
      // event would no longer verify.
      if (outcome.inputs_hash !== undefined) payload.inputs_hash = outcome.inputs_hash
      await this.emit("approval.granted", payload)
    } else if (outcome.kind === "denied") {
      const payload: ApprovalDeniedPayload = {
        request_id: outcome.request_id,
        action_id: outcome.action_id,
        approver_id: outcome.approver_id,
        at,
      }
      if (outcome.reason !== undefined) payload.reason = outcome.reason
      if (signature !== undefined) payload.signature = signature
      if (outcome.inputs_hash !== undefined) payload.inputs_hash = outcome.inputs_hash
      await this.emit("approval.denied", payload)
    }
  }

  /**
   * The kernel's observation sink. Routes a freshly-validated
   * observation through the cognitive core and stashes the result
   * in the capture box so handleCallTool can pair it with the
   * returning Action.
   */
  private async observationSink(raw: Observation): Promise<void> {
    if (this.cognitive === undefined) {
      throw new Error("observationSink invoked before cognitive core was constructed")
    }
    // Rewrite the observation context to ensure the host-supplied
    // session/project IDs win even if the kernel falls back. Lift
    // sensitivity to at least the session's default — never below.
    const observation: Observation = {
      ...raw,
      context: {
        session_id: this.sessionId,
        project_id: this.config.project_id,
        actor_id: this.config.actor_id,
      },
      sensitivity: liftSensitivity(raw.sensitivity, this.config.default_sensitivity),
    }
    await this.emit("observation.recorded", observation)
    const ingest = await this.cognitive.ingest({
      observation,
      context: {
        actor_id: this.config.actor_id,
        project_id: this.config.project_id,
        session_id: this.sessionId,
        default_scope: this.config.default_scope,
        default_sensitivity: observation.sensitivity,
      },
    })
    await this.emit("cognitive.ingested", {
      observation_id: ingest.observation_id,
      claim_count: ingest.claims.length,
      belief_count: ingest.beliefs.length,
      world_model_keys: ingest.worldModelUpdates,
      world_model_withheld: ingest.worldModelWithheld,
    })
    for (const claim of ingest.claims) {
      await this.emit("claim.extracted", claim)
    }
    // Emit evidence sets alongside beliefs (dedup by id). The
    // injection-defense probe inspects these to assert that
    // external_document evidence flowed correctly.
    if (this.evidenceStore !== undefined) {
      const seenEvidenceIds = new Set<string>()
      for (const belief of ingest.beliefs) {
        const sets = await this.evidenceStore.forClaim(belief.claim_id)
        for (const set of sets) {
          if (seenEvidenceIds.has(set.id)) continue
          seenEvidenceIds.add(set.id)
          await this.emit("evidence.assessed", set)
        }
      }
    }
    for (const belief of ingest.beliefs) {
      await this.emit("belief.adopted", belief)
    }
    // Key by invocation_id (== kernel action.id). Overlapping
    // tools/call requests each land in their own slot; no race.
    this.captures.set(observation.source.invocation_id, { observation, ingest })
  }

  /**
   * Stop the proxy gracefully: emit `guard.session.ended` (or
   * `guard.session.failed` when the upstream transport failed), stop
   * the upstream transport, then stop each downstream connection.
   * Safe to call multiple times.
   */
  async stop(): Promise<void> {
    if (!this.started) return
    // Signal any in-flight approval wait to bail before we tear down tools and
    // close the session, so it cannot resolve/execute against a dead proxy.
    this.stopping = true
    try {
      // Best-effort: if the log is unwritable (operator broke the
      // partition mid-session, disk filled up, …), do not let the
      // failed emit prevent the rest of stop() from running. The
      // finally block still tears down the upstream + downstreams
      // + tool registrations.
      try {
        const failure = this.upstream?.failure
        const at = new Date().toISOString()
        await (failure === undefined
          ? this.emit("guard.session.ended", { ended_at: at })
          : this.emit("guard.session.failed", { reason: failure, at }))
      } catch {
        // best-effort
      }
    } finally {
      try {
        await this.upstream?.stop()
      } catch {
        // Closing upstream is best-effort — the wrapped agent may
        // have already closed its side.
      }
      await this.stopDownstreamsQuiet()
      // Drop every action-kernel registration this proxy installed
      // so a subsequent MCPProxy in the same process can register
      // overlapping names cleanly. Without this, the second proxy
      // would either fail to register (registry rejects duplicates)
      // or — worse, pre-Codex-review — silently route through this
      // proxy's now-dead closure.
      this.deregisterTools()
      // Clear the advertised catalog too. If the SAME proxy
      // instance is later restarted, start() repopulates the
      // array; leaving the prior contents would let `tools/list`
      // advertise stale duplicates.
      this.namespacedTools = []
      this.started = false
    }
  }

  private async stopDownstreamsQuiet(): Promise<void> {
    await Promise.allSettled(this.downstreams.map((d) => d.stop()))
  }

  /**
   * Emit an audit event for a `tools/call` the proxy refused before
   * reaching the kernel. Covers three classes:
   *
   *   - `tool_not_advertised`: name outside this proxy's
   *     `registeredToolNames` (round-5 gate). A wrapped agent
   *     attempting to invoke a tool we never advertised — bypass
   *     attempt or stale call.
   *   - `tool_registration_lost`: name passed the membership check
   *     but the kernel registry returned undefined. Should be a
   *     no-op invariant; logged so sentinels can flag the race.
   *   - `proxy_not_initialised`: handleCallTool reached before
   *     `start()` wired the kernel. Defensive — should not happen
   *     in practice.
   *
   * Best-effort: if the event log itself is broken (sub-case P
   * territory), swallow the secondary error so the synthetic
   * CallToolResult still reaches the agent.
   */
  private async emitCallRefused(input: {
    kind: "tool_not_advertised" | "tool_registration_lost" | "proxy_not_initialised"
    tool_name: string
    args: Record<string, unknown>
    reason: string
  }): Promise<void> {
    try {
      await this.emit("mcp_proxy.call_refused", {
        ...input,
        refused_at: new Date().toISOString(),
      })
    } catch {
      // best-effort
    }
  }

  /**
   * Synthesize a `decision.made` for the next action from the arbiter's
   * conservative belief-dependency set (ADR-0003). Returns the new decision id,
   * or `undefined` when no arbiter is wired or the set is empty — the action then
   * carries no decision link and is gated by contract + rule + subject-agnostic
   * signals only, exactly as the pre-sentinel proxy.
   *
   * The set is cumulative and never shrinks mid-session (the proxy never removes
   * from it): an opaque agent must not be able to drain its own obligations by
   * re-proposing a held call or running a low-trust filler. The emit is awaited so
   * the arbiter has observed the `decision.made` (firing any belief-scoped
   * sentinel and projecting `decision_id → belief_dependencies`) before the caller
   * arbitrates.
   */
  private async synthesizeDecision(): Promise<string | undefined> {
    if (this.arbiter === undefined) return undefined
    const beliefIds = this.arbiter.observedBeliefIds()
    if (beliefIds.length === 0) return undefined
    const id = randomUUID()
    const decision: Decision = {
      id,
      question:
        "synthesized: which beliefs observed this session could the proxied tool call depend on?",
      options: [{ id: "proceed", description: "proceed with the proxied tool call" }],
      selected_option_id: "proceed",
      // Deterministic synthetic rationale; a full backing Explanation is a
      // follow-up (ADR-0003) and does not change gating.
      rationale_id: `synthesized-decision-rationale:${id}`,
      belief_dependencies: beliefIds,
      policy_dependencies: [],
      made_by: PROXY_DECISION_SYNTHESIS_ACTOR,
      made_at: new Date().toISOString(),
    }
    // Attribute the synthesized decision to the synthesis actor, not the agent —
    // the audit must show this link as the proxy's inference (ADR-0003).
    await this.emit("decision.made", decision, { actor_id: PROXY_DECISION_SYNTHESIS_ACTOR })
    return id
  }

  private async emit(
    type: string,
    payload: unknown,
    options?: {
      causal_parent_ids?: string[]
      /**
       * Override the envelope `actor_id`. Used for events the proxy authors on
       * behalf of a governance layer rather than the agent: the synthesis actor
       * for `decision.made`, the sentinel actor for `sentinel.alerted@1`. Defaults
       * to the agent `actor_id`.
       */
      actor_id?: string
      /**
       * Override the envelope `schema_version`. `sentinel.alerted@1` carries the
       * canonical `SENTINEL_ALERTED_SCHEMA_VERSION`, not the generic session
       * version. Defaults to `"0.1.0"`.
       */
      schema_version?: string
      /**
       * Skip feeding the arbiter for this emit. Set on the recursive
       * `sentinel.alerted` emit so the feed bottoms out at depth one. Defaults to
       * feeding (when an arbiter is wired).
       */
      feedArbiter?: boolean
    },
  ): Promise<void> {
    // `append` returns the full envelope with `seq`/`logical_clock` assigned —
    // that is what the arbiter observes (sentinels read it positionally).
    const envelope = await this.writer.append({
      id: randomUUID(),
      type,
      schema_version: options?.schema_version ?? "0.1.0",
      project_id: this.config.project_id,
      session_id: this.sessionId,
      actor_id: options?.actor_id ?? this.config.actor_id,
      timestamp: new Date().toISOString(),
      causal_parent_ids: options?.causal_parent_ids ?? [],
      payload,
      payload_hash: canonicalHash(payload),
      versions: { schema_registry_version: "0.1.0" },
    })

    // Feed the sentinel→action bridge (when wired). Mirrors guard.wrap()'s emit:
    // the arbiter buffers the alerts that land and projects the decision/belief
    // views; we surface each landed alert as `sentinel.alerted@1` on this SAME
    // writer (the proxy stays the sole log writer). The arbiter ignores
    // `sentinel.alerted` events and the recursive emit passes `feedArbiter:false`,
    // so the re-entry bottoms out at depth one for any sentinel set. Unlike guard,
    // the proxy has no agent-facing emit channel — every event it writes is
    // host-authored — so the "only host events feed the arbiter" boundary is
    // structural here (the opaque agent cannot emit at all).
    if (this.arbiter !== undefined && options?.feedArbiter !== false) {
      try {
        const alerts = await this.arbiter.observe(envelope)
        for (const alert of alerts) {
          await this.emit(SENTINEL_ALERTED_EVENT_TYPE, alert.payload, {
            causal_parent_ids: alert.causal_parent_ids,
            actor_id: this.arbiter.actorId,
            schema_version: SENTINEL_ALERTED_SCHEMA_VERSION,
            feedArbiter: false,
          })
        }
      } catch (err) {
        // Best-effort and non-blocking: a faulty/hostile sentinel — or a finding
        // that fails schema validation — must NOT abort the governed session.
        // Record a `guard.sentinel.failed` status event directly on the writer
        // (so it cannot re-enter the arbiter) and continue; only this one alert
        // pass is lost. Mirrors guard.wrap() (PR #54 review, F2).
        const failure = {
          for_event_id: envelope.id,
          for_event_type: envelope.type,
          error: err instanceof Error ? err.message : String(err),
        }
        await this.writer
          .append({
            id: randomUUID(),
            type: "guard.sentinel.failed",
            schema_version: "0.1.0",
            project_id: this.config.project_id,
            session_id: this.sessionId,
            actor_id: this.config.actor_id,
            timestamp: new Date().toISOString(),
            causal_parent_ids: [envelope.id],
            payload: failure,
            payload_hash: canonicalHash(failure),
            versions: { schema_registry_version: "0.1.0" },
          })
          // If even the status append fails, give up silently — observability
          // must never break governance.
          .catch(() => {})
      }
    }
  }

  private blastRadiusFor(_toolName: string): ActionContract["blast_radius"] {
    // The tool_defaults block carries blast_radius alongside
    // reversibility etc. We don't have a typed handle on it from
    // the action-kernel `Tool` (which stores reversibility but not
    // blast_radius). Re-derive from config.
    const defaults = this.config.tool_defaults[_toolName] ?? CONSERVATIVE_TOOL_DEFAULTS
    return defaults.blast_radius
  }

  private dataSensitivityFor(
    sessionSensitivity: ProxyConfig["default_sensitivity"],
  ): ActionContract["data_sensitivity"] {
    switch (sessionSensitivity) {
      case "public":
        return "public"
      case "secret":
        return "secret"
      case "internal":
      case "confidential":
        return "private"
    }
  }

  private takeCapture(
    actionId: string,
    toolName: string,
  ): { observation: Observation; ingest: IngestResult } {
    const captured = this.captures.get(actionId)
    this.captures.delete(actionId)
    if (captured === undefined) {
      throw new Error(
        `MCPProxy: tool '${toolName}' (action ${actionId}) completed without producing an observation`,
      )
    }
    return captured
  }

  /**
   * Drop every action-kernel registration this proxy made at
   * `start()`. Idempotent: callable from both `stop()` and the
   * start-error rollback path without double-unregistering.
   */
  private deregisterTools(): void {
    for (const name of this.registeredToolNames) {
      unregisterTool(name)
    }
    this.registeredToolNames.clear()
  }
}

/**
 * Reconstruct an MCP `CallToolResult`-shaped object from the
 * observation payload, faithful to what the downstream returned.
 *
 * Text, image, audio, and resource blocks pass through unchanged
 * (the upstream MCP transport accepts the same union). For an
 * `"unknown"` block — recorded when a downstream emits a content
 * kind Lodestar's schema doesn't model yet — we surface the
 * original wire bytes as a text descriptor; the agent loses the
 * non-textual payload in that path, but only for content kinds the
 * SDK itself doesn't yet recognise, which is a much narrower
 * failure than the pre-fix behavior (text-only round-trip for
 * everything).
 *
 * Pre-Codex review this function downgraded image/audio/resource
 * blocks to text placeholders, which silently corrupted any
 * downstream tool that returned non-text content. The widened
 * `CallToolContentBlock` union (see `policy-result.ts`) is what
 * makes the typed round-trip below possible.
 */
function payloadToCallToolResult(payload: MCPToolResultObservationPayload): CallToolResultLike {
  const content: CallToolContentBlock[] = payload.content.map((block) => {
    // For every known block kind we copy the documented fields then
    // pass any preserved extras (annotations, block-level _meta,
    // future spec additions) through unchanged. The observation
    // schema's `.catchall(z.unknown())` keeps these extras alive on
    // the inbound side; this loop ensures the upstream round-trip
    // emits them too. Pre-Codex review the round-trip cherry-picked
    // documented fields and silently lost the rest.
    if (block.type === "text") {
      const out: Record<string, unknown> = { type: "text", text: block.text }
      copyBlockExtras(block, out, ["type", "text"])
      return out as CallToolContentBlock
    }
    if (block.type === "image") {
      const out: Record<string, unknown> = {
        type: "image",
        data: block.data,
        mimeType: block.mimeType,
      }
      copyBlockExtras(block, out, ["type", "data", "mimeType"])
      return out as CallToolContentBlock
    }
    if (block.type === "audio") {
      const out: Record<string, unknown> = {
        type: "audio",
        data: block.data,
        mimeType: block.mimeType,
      }
      copyBlockExtras(block, out, ["type", "data", "mimeType"])
      return out as CallToolContentBlock
    }
    if (block.type === "resource") {
      const resource: Record<string, unknown> = { uri: block.resource.uri }
      if (block.resource.mimeType !== undefined) resource.mimeType = block.resource.mimeType
      if (block.resource.text !== undefined) resource.text = block.resource.text
      if (block.resource.blob !== undefined) resource.blob = block.resource.blob
      copyBlockExtras(block.resource as unknown as Record<string, unknown>, resource, [
        "uri",
        "mimeType",
        "text",
        "blob",
      ])
      const out: Record<string, unknown> = {
        type: "resource",
        resource,
      }
      copyBlockExtras(block, out, ["type", "resource"])
      return out as CallToolContentBlock
    }
    if (block.type === "resource_link") {
      const out: Record<string, unknown> = {
        type: "resource_link",
        uri: block.uri,
        name: block.name,
      }
      if (block.title !== undefined) out.title = block.title
      if (block.description !== undefined) out.description = block.description
      if (block.mimeType !== undefined) out.mimeType = block.mimeType
      if (block.size !== undefined) out.size = block.size
      copyBlockExtras(block, out, [
        "type",
        "uri",
        "name",
        "title",
        "description",
        "mimeType",
        "size",
      ])
      return out as CallToolContentBlock
    }
    // type === "unknown" — Lodestar can't classify this block kind.
    // Surface it as a text descriptor so the agent sees something
    // rather than silently dropping it; the raw block is still in
    // the observation payload for audit.
    return {
      type: "text",
      text: `[Lodestar proxy: downstream returned a content block of kind '${block.original_type}' that Lodestar does not yet model. The raw block is preserved in the event log.]`,
    }
  })
  const result: CallToolResultLike = {
    content,
    isError: payload.is_error,
  }
  // Round-trip `structuredContent` if the downstream supplied it.
  // Tools with declared output schemas use it to expose typed data.
  if (payload.structured_content !== undefined) {
    result.structuredContent = payload.structured_content
  }
  // Round-trip result-level `_meta` (progress tokens, task
  // associations, server-defined extensions). Pre-Codex review this
  // was dropped, breaking agents that consume the field.
  if (payload.meta !== undefined) {
    result._meta = payload.meta
  }
  return result
}

/**
 * Copy any forward-compatible MCP fields from `block` onto `out`,
 * skipping the documented keys the caller has already populated.
 * Mirrors `copyExtras` in tool-adapter.ts but lives in proxy.ts to
 * keep round-trip-time and capture-time logic close to their
 * respective entry points.
 */
function copyBlockExtras(block: unknown, out: Record<string, unknown>, excluded: string[]): void {
  if (block === null || typeof block !== "object") return
  const skip = new Set(excluded)
  for (const key of Object.keys(block as Record<string, unknown>)) {
    if (skip.has(key)) continue
    out[key] = (block as Record<string, unknown>)[key]
  }
}

function liftSensitivity(
  observed: Observation["sensitivity"],
  floor: ProxyConfig["default_sensitivity"],
): Observation["sensitivity"] {
  const order: Record<Observation["sensitivity"], number> = {
    public: 0,
    internal: 1,
    confidential: 2,
    secret: 3,
  }
  return order[observed] >= order[floor] ? observed : floor
}

function lastFailureDetail(action: Action): string | undefined {
  for (let i = action.audit.length - 1; i >= 0; i--) {
    const step = action.audit[i]
    if (step && (step.phase === "failed" || step.phase === "rejected")) {
      return step.detail
    }
  }
  return undefined
}

/** How often the proxy re-reads the log while waiting on a held action. */
const APPROVAL_POLL_INTERVAL_MS = 100

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/**
 * Find an out-of-band `approval.granted@1` / `approval.denied@1` event matching
 * this request and build the bound `ApprovalOutcome`. Returns `undefined` if
 * none qualifies yet. First qualifying match wins — one resolution is expected
 * per request, and `ActionKernel.resolve()` re-validates the binding regardless.
 *
 * Guards beyond the id match:
 * - **Deadline:** an event recorded *after* `notAfter` (the request's deadline)
 *   is skipped — a late grant is a timeout, not an approval.
 * - **Schema:** the payload is validated against the core
 *   `ApprovalGrantedPayloadSchema` / `ApprovalDeniedPayloadSchema`; a malformed
 *   event is skipped, never accepted with a fabricated `approver_id`.
 *
 * Shape validation is *not* the trust boundary. `.approvals/` is a sibling of the
 * NDJSON log under the same `log_root`, so a local writer who can forge a
 * side-channel file can equally append a forged `approval.granted@1` to the log.
 * The caller therefore runs the SAME Ed25519 signature gate on this log outcome
 * as on a channel one (ADR-0010): this function returns the verification `doc`
 * (the matched payload + its `kind`) and the event's `signature` + `eventId` so
 * `waitForResolution` can verify it.
 *
 * `isRejected(eventId)` skips events a prior poll already rejected, so the scan
 * continues PAST a forged event to a later *valid* signed log resolution for the
 * same request — a forged event planted first must not permanently mask a genuine
 * in-process / UI log approval that lands after it.
 */
function resolutionOutcomeFor(
  events: EventEnvelope[],
  requestId: string,
  actionId: string,
  notAfter: string | undefined,
  isRejected: (eventId: string) => boolean,
):
  | {
      outcome: ApprovalOutcome
      doc: ApprovalResolutionDoc
      signature: Signature | undefined
      eventId: string
    }
  | undefined {
  for (const e of events) {
    if (e.type !== "approval.granted" && e.type !== "approval.denied") continue
    if (notAfter !== undefined && e.timestamp > notAfter) continue
    if (isRejected(e.id)) continue
    const schema =
      e.type === "approval.granted" ? ApprovalGrantedPayloadSchema : ApprovalDeniedPayloadSchema
    const parsed = schema.safeParse(e.payload)
    if (!parsed.success) continue
    const p = parsed.data
    if (p.request_id !== requestId || p.action_id !== actionId) continue
    const kind = e.type === "approval.granted" ? "granted" : "denied"
    return {
      outcome: {
        kind,
        action_id: p.action_id,
        request_id: p.request_id,
        approver_id: p.approver_id,
        reason: p.reason,
        at: p.at,
        ...(p.inputs_hash !== undefined ? { inputs_hash: p.inputs_hash } : {}),
      },
      // The full parsed payload + kind is a superset of ApprovalResolutionDoc;
      // `verifyApprovalSignature` rebuilds the canonical fields itself (so this
      // can never drift from the signed field set), `signature` rides separately.
      doc: { ...p, kind },
      signature: p.signature,
      eventId: e.id,
    }
  }
  return undefined
}

/**
 * **Every** `approval.granted@1` / `approval.denied@1` in the log bound to this
 * request and inside its deadline, as canonical resolution documents plus their
 * signatures and envelope ids — the accumulating counterpart of
 * {@link resolutionOutcomeFor}, for the M-of-N quorum path (ADR-0041).
 *
 * The single-approver path stops at the first qualifying event because one
 * resolution is expected per request. A quorum request expects N, so this returns
 * them all in log order and leaves *both* trust decisions to the caller: whether
 * each signature verifies (the caller's pinned keys) and whether the set meets the
 * threshold (`evaluateQuorum`). It applies only the two checks that are purely
 * structural — the request/action binding and the deadline — and no signature
 * check, deliberately, so that gate lives in exactly one place per host.
 *
 * There is no `isRejected` skip list here: a forged event is filtered by the
 * caller's signature gate on every pass, and unlike the single-approver path
 * there is nothing for it to "mask" — the scan does not stop at the first hit.
 *
 * The deadline is applied to the approver's **signed** `at`, NOT to the envelope
 * timestamp the single-approver scan uses. The two measure different things: the
 * signed field is when the approver decided (inside the signed bytes, so it cannot
 * be backdated without their key), while the envelope is when THIS HOST got around
 * to appending it. Filtering on the envelope charges the approver for the host's
 * own latency — a poll interval, a slow log write — so the Mth vote could be
 * accepted at promotion, written, and then ignored, expiring a quorum that was
 * actually reached in time. Nothing is weakened: `evaluateQuorum` re-checks the
 * same signed `at` against the same deadline, and the signed field is the one an
 * attacker cannot move.
 */
function allResolutionsFor(
  events: EventEnvelope[],
  requestId: string,
  actionId: string,
  notAfter: string | undefined,
): Array<{ doc: ApprovalResolutionDoc; signature: Signature | undefined; eventId: string }> {
  const found: Array<{
    doc: ApprovalResolutionDoc
    signature: Signature | undefined
    eventId: string
  }> = []
  for (const e of events) {
    if (e.type !== "approval.granted" && e.type !== "approval.denied") continue
    const schema =
      e.type === "approval.granted" ? ApprovalGrantedPayloadSchema : ApprovalDeniedPayloadSchema
    const parsed = schema.safeParse(e.payload)
    if (!parsed.success) continue
    const p = parsed.data
    if (p.request_id !== requestId || p.action_id !== actionId) continue
    if (notAfter !== undefined && Date.parse(p.at) > Date.parse(notAfter)) continue
    const kind = e.type === "approval.granted" ? "granted" : "denied"
    found.push({ doc: { ...p, kind }, signature: p.signature, eventId: e.id })
  }
  return found
}

/**
 * Build the bound `ApprovalOutcome` from a side-channel resolution file, or
 * `undefined` if there is none yet, it is for a different action, or the
 * approver's decision time is after the deadline.
 *
 * The deadline guard mirrors `resolutionOutcomeFor`'s but compares *numerically*
 * (`Date.parse(at) <= deadlineAt`) rather than lexically: the side-channel `at`
 * is resolver-supplied and `TimestampSchema` permits a non-UTC offset, so a
 * lexical string compare against the UTC deadline would be wrong. A resolution
 * dated after the deadline is a timeout, never a late approval — the same rule
 * the log path applies. The request-id AND action-id matches are the binding at
 * the trust boundary: a channel (file keyed by `request_id`, or a misrouted /
 * hostile HTTP service) must not resolve THIS request with a resolution issued
 * for a different one — even one validly signed for the same action — which would
 * leave the real `approval.requested` open in projections. `ActionKernel.resolve()`
 * re-validates the action binding regardless.
 */
function channelOutcomeFor(
  resolution: ApprovalResolution | undefined,
  requestId: string,
  actionId: string,
  deadlineAt: number,
): ApprovalOutcome | undefined {
  if (resolution === undefined) return undefined
  if (resolution.request_id !== requestId) return undefined
  if (resolution.action_id !== actionId) return undefined
  const at = Date.parse(resolution.at)
  if (Number.isNaN(at) || at > deadlineAt) return undefined
  return resolutionToOutcome(resolution)
}
