/**
 * Writes one event log with a **published** Lodestar release, for
 * `src/old-version-logs.test.ts`. Not part of the build: it runs in a scratch
 * directory that has the old packages installed, never against this workspace.
 * See README.md beside this file for the commands.
 *
 *   bun generate.ts <project-dir> <log-root>
 */
import { registerFsReadTool } from "@qmilab/lodestar-adapter-filesystem"
import { registerGitStatusTool } from "@qmilab/lodestar-adapter-git"
import { type Actor, registry } from "@qmilab/lodestar-core"
import { EventLogReader, EventLogWriter } from "@qmilab/lodestar-event-log"
import {
  type ApprovalResolver,
  type GuardContext,
  alwaysHoldsChecker,
  authorizeResolution,
  autoApprovePolicy,
  registerTool,
  runGuarded,
} from "@qmilab/lodestar-guard"
import { projectChain } from "@qmilab/lodestar-trace"
import { z } from "zod"

const [projectDir, logRoot] = process.argv.slice(2)
if (!projectDir || !logRoot) throw new Error("usage: bun generate.ts <project-dir> <log-root>")
const PROJECT_ID = "old-version-log"

registerFsReadTool(projectDir)
registerGitStatusTool(projectDir)
registry.register("fixture.publish@1", z.object({ published: z.boolean() }))
registerTool({
  name: "fixture.publish",
  inputs: z.object({ target: z.string(), note: z.string().optional() }),
  output_schema_key: "fixture.publish@1",
  effects: ["network"],
  reversibility: "irreversible",
  required_trust_level: 4,
  sandbox: "controlled-network",
  permissions: [],
  async execute() {
    return { published: true }
  },
})

const APPROVER: Actor = {
  id: "fixture-approver",
  kind: "human",
  display_name: "Fixture approver",
  authority_scope: [{ level: "global", identifier: "*" }],
  trust_baseline: 1,
  sensitivity_clearance: "secret",
  created_at: "2026-06-04T00:00:00Z",
}

// Grants the first held action and denies the second, so both outcomes are logged.
let held = 0
const resolver: ApprovalResolver = async (request) => {
  const kind = held++ === 0 ? "granted" : "denied"
  const auth = authorizeResolution(request, APPROVER, kind, { reason: `fixture ${kind}` })
  if (!auth.authorized) throw new Error(auth.reason)
  return auth.outcome
}

async function loop(ctx: GuardContext): Promise<void> {
  await ctx.callTool("git.status", { repo: "." }, { intent: "read project state" })
  await ctx.callTool("fs.read", { path: "README.md" }, { intent: "read the readme" })
  await ctx.callTool("fixture.publish", { target: "a" }, { intent: "held, then granted" })
  await ctx
    .callTool(
      "fixture.publish",
      { target: "b", note: "é \u{1F6F0} x" },
      { intent: "held, then denied" },
    )
    .catch(() => undefined)
  // `undefined` is a legal payload; JSON drops the key, so this line has no `payload`.
  await ctx.emit("agent.note", undefined)
}

const { session_id } = await runGuarded(loop, {
  project_id: PROJECT_ID,
  actor_id: "fixture-agent",
  log_root: logRoot,
  default_scope: { level: "project", identifier: PROJECT_ID },
  default_sensitivity: "internal",
  policy_gate: autoApprovePolicy({ auto_approve_up_to: 2, approver_id: "fixture-policy" }),
  precondition_checker: alwaysHoldsChecker,
  approval_resolver: resolver,
})

// An offset without a colon and a time without seconds were both valid timestamps.
const writer = new EventLogWriter(logRoot)
const today = new Date().toISOString().slice(0, 10)
for (const timestamp of [`${today}T23:58:00+0530`, `${today}T23:59Z`]) {
  await writer.append({
    id: `fixture-${timestamp}`,
    type: "agent.note",
    schema_version: "0.1.0",
    project_id: PROJECT_ID,
    session_id,
    actor_id: "fixture-agent",
    timestamp,
    causal_parent_ids: [],
    payload: { z: 1, a: [null, { b: 1.5 }] },
    versions: {},
  })
}

// What this release itself makes of the log: the expectation the test holds newer
// releases to.
const events = await new EventLogReader(logRoot).readSession(PROJECT_ID, session_id)
const chain = projectChain(events, { session_id, project_id: PROJECT_ID }) as unknown as Record<
  string,
  unknown
>
const size = (v: unknown) =>
  Array.isArray(v) ? v.length : v instanceof Map || v instanceof Set ? v.size : undefined
const counts = Object.fromEntries(
  Object.entries(chain).flatMap(([k, v]) => (size(v) === undefined ? [] : [[k, size(v)]])),
)
await Bun.write(
  `${logRoot}/expected.json`,
  `${JSON.stringify({ session_id, events: events.length, projection_sizes: counts }, null, 2)}\n`,
)
