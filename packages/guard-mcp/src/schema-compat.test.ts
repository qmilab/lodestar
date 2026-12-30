import { describe, expect, it } from "bun:test"
import { ApprovalsConfigSchema, ProxyConfigSchema } from "./config.js"
import { MCPToolResultObservationSchema } from "./observation.js"

/** Behaviour a zod major must not move under the proxy (ADR-0043). */

describe("an omitted approvals.channel", () => {
  const base = {
    project_id: "p",
    actor_id: "a",
    session_id: "s",
    default_scope: { level: "project", identifier: "p" },
    downstream_servers: [{ name: "d", command: "x" }],
  }

  it("stays absent instead of being filled with the shared schema's default", () => {
    expect("channel" in ApprovalsConfigSchema.parse({ allow_unsigned: true })).toBe(false)
    const config = ProxyConfigSchema.parse({ ...base, approvals: { allow_unsigned: true } })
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

describe("a recorded unknown content block with no raw value", () => {
  it("still parses", () => {
    const { content } = MCPToolResultObservationSchema.shape
    const block = { type: "unknown" as const, original_type: "future" }
    expect(content.safeParse([block]).data).toStrictEqual([block])
  })
})
