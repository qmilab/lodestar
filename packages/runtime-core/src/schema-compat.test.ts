import { describe, expect, it } from "bun:test"
import { ApprovalsConfigSchema, RuntimeGateConfigSchema } from "./config.js"
import { RuntimeToolResultObservationSchema } from "./observation.js"
import { InboundMessageSchema } from "./protocol.js"

/** Behaviour a zod major must not move under the gate (ADR-0043). */

describe("an omitted approvals.channel", () => {
  const base = {
    project_id: "p",
    actor_id: "a",
    session_id: "s",
    default_scope: { level: "project", identifier: "p" },
  }

  it("stays absent instead of being filled with the shared schema's default", () => {
    expect("channel" in ApprovalsConfigSchema.parse({ allow_unsigned: true })).toBe(false)
    const config = RuntimeGateConfigSchema.parse({ ...base, approvals: { allow_unsigned: true } })
    expect("channel" in (config.approvals ?? {})).toBe(false)
  })

  it("still validates a declared channel and applies that channel's own defaults", () => {
    const { channel } = ApprovalsConfigSchema.parse({
      channel: { kind: "http", endpoint: "https://approvals.example" },
    })
    expect(channel).toMatchObject({ kind: "http", allow_http: false, timeout_ms: 15_000 })
    expect(ApprovalsConfigSchema.safeParse({ channel: { kind: "ftp" } }).success).toBe(false)
  })
})

describe("a tool result with no output", () => {
  it("is accepted on the wire from the hook", () => {
    const parsed = InboundMessageSchema.safeParse({ type: "tool_result", id: 1 })
    expect(parsed.data).toStrictEqual({ type: "tool_result", id: 1, documents: [] })
  })

  it("is accepted as a recorded observation", () => {
    const parsed = RuntimeToolResultObservationSchema.safeParse({ tool_name: "t", args: {} })
    expect(parsed.data).toStrictEqual({ tool_name: "t", args: {}, documents: [] })
  })
})
