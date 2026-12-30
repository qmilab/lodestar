/**
 * A minimal stdio MCP server that misbehaves on request, for
 * `src/downstream-limits.test.ts`. Hand-written JSON-RPC, because a real SDK
 * server would refuse to send these results.
 */
interface Request {
  id?: number
  method: string
  params?: { name?: string; protocolVersion?: string }
}

const RESULTS: Record<string, () => unknown> = {
  ok: () => ({ content: [{ type: "text", text: "fine" }] }),
  // Every element is invalid, so an unbounded validator reports each one.
  malformed: () => ({ content: Array(100_000).fill(0) }),
  // Valid, but over the SDK's 10 MiB limit for one stdio message.
  oversized: () => ({ content: [{ type: "text", text: "x".repeat(11 * 1024 * 1024) }] }),
}

function resultFor(request: Request): unknown {
  switch (request.method) {
    case "initialize":
      return {
        protocolVersion: request.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "oversized-results", version: "1" },
      }
    case "tools/list":
      return {
        tools: Object.keys(RESULTS).map((name) => ({ name, inputSchema: { type: "object" } })),
      }
    case "tools/call":
      return RESULTS[request.params?.name ?? ""]?.()
  }
}

let buffered = ""
process.stdin.on("data", (chunk) => {
  buffered += chunk
  const lines = buffered.split("\n")
  buffered = lines.pop() ?? ""
  for (const line of lines) {
    const request = JSON.parse(line) as Request
    if (request.id === undefined) continue
    const message = { jsonrpc: "2.0", id: request.id, result: resultFor(request) }
    process.stdout.write(`${JSON.stringify(message)}\n`)
  }
})
