import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventLogReader, EventLogWriter, canonicalHash } from "@qmilab/lodestar-event-log"
import { projectChain, renderReport } from "./index.js"

/**
 * Logs written by published releases must keep reading, hashing, projecting and
 * re-serializing exactly as they did. See `test-fixtures/event-logs/README.md`.
 */
const FIXTURES = join(import.meta.dir, "../test-fixtures/event-logs")
const PROJECT_ID = "old-version-log"
const VERSIONS = ["0.4.0", "0.5.0", "0.6.0"]

const onDisk = (root: string): string =>
  readdirSync(join(root, PROJECT_ID))
    .sort()
    .map((file) => readFileSync(join(root, PROJECT_ID, file), "utf8"))
    .join("")

describe.each(VERSIONS)("an event log written by %s", (version) => {
  const root = join(FIXTURES, version)
  const raw = onDisk(root)
  const lines = raw.trimEnd().split("\n")
  const expected = JSON.parse(readFileSync(join(root, "expected.json"), "utf8")) as {
    session_id: string
    events: number
    projection_sizes: Record<string, number>
  }

  test("still contains the lines a stricter schema would refuse", () => {
    expect(lines.filter((line) => !("payload" in JSON.parse(line)))).toHaveLength(1)
    expect(lines.filter((line) => /"timestamp":"[^"]*\+0530"/.test(line))).toHaveLength(1)
    expect(lines.filter((line) => /"timestamp":"[^"]*T\d\d:\d\dZ"/.test(line))).toHaveLength(1)
  })

  test("reads back exactly what is on disk", async () => {
    const events = await new EventLogReader(root).readAll(PROJECT_ID)
    expect(events).toHaveLength(expected.events)
    // Stringified, so a key added, dropped or reordered by the parse also fails.
    expect(events.map((event) => JSON.stringify(event))).toEqual(lines)
  })

  test("keeps every canonical payload hash", async () => {
    const events = await new EventLogReader(root).readAll(PROJECT_ID)
    expect(events.map((event) => canonicalHash(event.payload))).toEqual(
      events.map((event) => event.payload_hash),
    )
  })

  test("projects to the same chain and renders", async () => {
    const { session_id } = expected
    const events = await new EventLogReader(root).readSession(PROJECT_ID, session_id)
    const chain = projectChain(events, { session_id, project_id: PROJECT_ID })
    const sizes = Object.fromEntries(
      Object.keys(expected.projection_sizes).map((key) => {
        const value = chain[key as keyof typeof chain]
        return [key, value instanceof Set ? value.size : (value as unknown[]).length]
      }),
    )
    expect(sizes).toEqual(expected.projection_sizes)
    expect(renderReport(chain)).toContain(session_id)
  })

  test("is rewritten byte for byte by the current writer", async () => {
    const copy = mkdtempSync(join(tmpdir(), "lodestar-old-log-"))
    try {
      const writer = new EventLogWriter(copy)
      for (const event of await new EventLogReader(root).readAll(PROJECT_ID)) {
        await writer.append(event)
      }
      expect(onDisk(copy)).toBe(raw)
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })
})
