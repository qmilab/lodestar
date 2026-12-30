import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { EventLogReader } from "@qmilab/lodestar-event-log"
import { DownstreamServerConfigSchema, ProxyConfigSchema } from "./config.js"
import { DownstreamConnection } from "./downstream.js"
import { MCPProxy } from "./proxy.js"
import { UpstreamServer } from "./upstream.js"

const SERVER = join(import.meta.dir, "../test-fixtures/oversized-results-server.ts")
const OVER_LIMIT = 11 * 1024 * 1024
const SIZE_ERROR = "exceeded maximum size"

/**
 * A downstream server is untrusted, so one bad result must cost a failed call and
 * not the proxy process. The limits are the MCP SDK's (malformed results since
 * 1.32.3, message size since 1.30.0); these tests hold our SDK minimum to them.
 */
describe("a downstream result the SDK refuses", () => {
  let connection: DownstreamConnection

  beforeEach(async () => {
    connection = new DownstreamConnection(
      DownstreamServerConfigSchema.parse({
        name: "oversized",
        command: process.execPath,
        args: [SERVER],
      }),
      { name: "transport-limits-test", version: "1" },
    )
    await connection.start()
  })
  afterEach(() => connection.stop())

  const failure = (tool: string): Promise<Error> =>
    connection.callTool(tool, {}).then(
      () => {
        throw new Error(`${tool} was accepted`)
      },
      (error: Error) => error,
    )

  it("reports a malformed result briefly, however many elements are invalid", async () => {
    // The message becomes the recorded failure reason. Before 1.32.3 it held an
    // entry for each of the 100,000 elements, over 100 MB in all.
    expect((await failure("malformed")).message.length).toBeLessThan(100_000)
    expect(await connection.callTool("ok", {})).toMatchObject({ content: [{ text: "fine" }] })
  })

  it("fails a message over 10 MiB, closes that connection, and says why each time", async () => {
    const first = (await failure("oversized")).message
    expect(first).toContain("Connection closed")
    expect(first).toContain(SIZE_ERROR)
    const next = (await failure("ok")).message
    expect(next).toContain("Not connected")
    expect(next).toContain(SIZE_ERROR)
  })
})

/** How the session ends decides what the audit log says about it. */
describe("the end of the agent's connection", () => {
  let logRoot: string
  let stdin: PassThrough
  let proxy: MCPProxy

  beforeEach(async () => {
    logRoot = mkdtempSync(join(tmpdir(), "lodestar-transport-limits-"))
    stdin = new PassThrough()
    proxy = new MCPProxy(
      ProxyConfigSchema.parse({
        project_id: "p",
        actor_id: "a",
        session_id: "s",
        log_root: logRoot,
        default_scope: { level: "project", identifier: "p" },
        downstream_servers: [{ name: "fake", command: process.execPath, args: [SERVER] }],
      }),
      {
        upstreamFactory: (tools, handler) =>
          new UpstreamServer(tools, handler, { name: "t", version: "1" }, stdin, new PassThrough()),
      },
    )
    await proxy.start()
  })
  afterEach(async () => {
    await proxy.stop()
    rmSync(logRoot, { recursive: true, force: true })
  })

  const recordedEnd = async () =>
    (await new EventLogReader(logRoot).readAll("p"))
      .filter((event) => /^guard\.session\.(ended|failed)$/.test(event.type))
      .map((event) => [event.type, (event.payload as { reason?: string }).reason])

  it("is a failed session when a request is over the limit", async () => {
    const closed = proxy.waitUntilClosed()
    stdin.write("x".repeat(OVER_LIMIT))
    await expect(closed).rejects.toThrow(SIZE_ERROR)
    await proxy.stop()
    expect(await recordedEnd()).toEqual([
      ["guard.session.failed", expect.stringContaining(SIZE_ERROR)],
    ])
  })

  it("is a normal end when the agent disconnects, even after a malformed line", async () => {
    const closed = proxy.waitUntilClosed()
    stdin.write("not json\n")
    stdin.end()
    await closed
    await proxy.stop()
    expect(await recordedEnd()).toEqual([["guard.session.ended", undefined]])
  })

  it("is a normal end when the proxy is stopped", async () => {
    const closed = proxy.waitUntilClosed()
    await proxy.stop()
    await closed // rejects if a requested stop is mistaken for a failure
    expect(await recordedEnd()).toEqual([["guard.session.ended", undefined]])
  })
})
