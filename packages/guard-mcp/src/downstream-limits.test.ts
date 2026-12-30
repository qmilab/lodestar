import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { join } from "node:path"
import { DownstreamServerConfigSchema } from "./config.js"
import { DownstreamConnection } from "./downstream.js"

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
        args: [join(import.meta.dir, "../test-fixtures/oversized-results-server.ts")],
      }),
      { name: "downstream-limits-test", version: "1" },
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

  it("fails a message over 10 MiB instead of buffering it, and closes that connection", async () => {
    expect((await failure("oversized")).message).toContain("Connection closed")
    expect((await failure("ok")).message).toContain("Not connected")
  })
})
