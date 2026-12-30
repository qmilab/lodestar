import { describe, expect, test } from "bun:test"
import type { z } from "zod"
import {
  ActionPreconditionSchema,
  ActionSchema,
  type EventEnvelope,
  EventEnvelopeSchema,
  NpmPackSourceSchema,
  type Observation,
  ObservationSchema,
  PACK_INDEX_SPEC_VERSION,
  type PackIndex,
  PackIndexSchema,
  PackLockEntrySchema,
  PredicateSchema,
  ProbeResultsBadgeSchema,
  RevisionSchema,
  SecurityScanBadgeSchema,
  TimestampSchema,
  generateEd25519KeyPair,
  signPackIndex,
  verifyPackIndexSignature,
} from "../index.js"

/**
 * Forms that already sit in event logs and signed documents, and that zod 4 would
 * refuse if the schemas used its defaults (ADR-0043). Narrowing any of these makes
 * existing data unreadable.
 */

const AT = "2026-06-02T10:00:00.000Z"

const envelope = {
  id: "e1",
  seq: 0,
  type: "agent.note",
  schema_version: "1",
  project_id: "p",
  session_id: "s",
  actor_id: "a",
  timestamp: AT,
  logical_clock: 0,
  causal_parent_ids: [],
  payload_hash: "0".repeat(64),
  versions: {},
}
const observation = {
  id: "o1",
  schema: "x@1",
  source: { tool: "t", invocation_id: "i", captured_at: AT },
  context: { session_id: "s", project_id: "p", actor_id: "a" },
  trust: "raw",
  sensitivity: "internal",
}
const action = {
  id: "a1",
  intent: "i",
  tool: "t",
  contract: {
    required_level: 1,
    blast_radius: "self",
    reversibility: "reversible",
    scope: { level: "project", identifier: "p" },
    data_sensitivity: "private",
    preconditions: [{ check_id: "c", must_revalidate_at_execution: true }],
  },
  phase: "proposed",
  audit: [],
  proposed_by: "a",
  proposed_at: AT,
}
const revision = {
  id: "r1",
  target_type: "belief",
  target_id: "b1",
  changes: [{ field: "truth_status" }],
  triggered_by: "a",
  rationale_id: "x",
  at: AT,
}

describe("a record whose untyped field is absent", () => {
  const cases: [string, z.ZodType, unknown][] = [
    ["EventEnvelope.payload", EventEnvelopeSchema, envelope],
    ["Observation.payload", ObservationSchema, observation],
    ["Action.inputs and its preconditions", ActionSchema, action],
    [
      "ActionPrecondition.parameters / expected_at_approval",
      ActionPreconditionSchema,
      action.contract.preconditions[0],
    ],
    ["Revision old_value / new_value", RevisionSchema, revision],
    ["Predicate.object", PredicateSchema, { subject: "s", relation: "r" }],
  ]
  test.each(cases)("%s parses, and the parse adds no key", (_name, schema, record) => {
    const parsed = schema.safeParse(record)
    expect(parsed.error?.issues ?? []).toEqual([])
    // Strict, so an added `undefined` key fails too.
    expect(parsed.data).toStrictEqual(record)
  })

  test("the inferred types still allow it", () => {
    // The assertion is the annotation: `tsc` fails here if `payload` becomes required.
    const typed: [EventEnvelope, Observation] = [
      envelope,
      { ...observation, trust: "raw", sensitivity: "internal" },
    ]
    expect(typed.some((record) => "payload" in record)).toBe(false)
  })
})

describe("timestamps", () => {
  const utc = [
    AT,
    "2026-06-02T10:00:00Z",
    "2026-06-02T10:00Z",
    "2026-06-02T10:00:00.123456789Z",
    "2024-02-29T00:00:00Z",
  ]
  const offset = ["2026-06-02T10:00:00+05:30", "2026-06-02T10:00:00+0530", "2026-06-02T10:00-08:00"]
  const invalid = [
    "",
    "2026-06-02",
    "2026-06-02T10:00:00",
    "2026-06-02T10:00:00+05",
    "2026-06-02t10:00:00z",
    "2026-02-29T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-06-02T24:00:00Z",
    "2026-06-02T10:00:60Z",
    ` ${AT}`,
    `${AT}\n`,
  ]

  test.each([...utc, ...offset])("TimestampSchema accepts %s", (value) => {
    expect(TimestampSchema.safeParse(value).success).toBe(true)
  })
  test.each(invalid)("TimestampSchema rejects %j", (value) => {
    expect(TimestampSchema.safeParse(value).success).toBe(false)
  })

  // Each field separately: they do not share one schema instance.
  const utcOnly: [string, z.ZodType][] = [
    ["ProbeResultsBadge.issued_at", ProbeResultsBadgeSchema.shape.issued_at],
    ["SecurityScanBadge.issued_at", SecurityScanBadgeSchema.shape.issued_at],
    ["PackIndex.generated_at", PackIndexSchema.shape.generated_at],
    ["PackLockEntry.added_at", PackLockEntrySchema.shape.added_at],
  ]
  test.each(utcOnly)("%s accepts every UTC form and no offset", (_name, schema) => {
    expect(utc.filter((value) => !schema.safeParse(value).success)).toEqual([])
    expect([...offset, ...invalid].filter((value) => schema.safeParse(value).success)).toEqual([])
  })
})

describe("a signed index", () => {
  // The loader verifies the parsed document, so a parse that rewrites any value
  // breaks a valid signature. zod 4's `.url()` trims.
  test.each(["https://registry.example/", " https://registry.example/ "])(
    "still verifies after parsing with registry %j",
    (registry) => {
      const { publicKeyPem, privateKeyPem } = generateEd25519KeyPair()
      const index: PackIndex = {
        index_version: PACK_INDEX_SPEC_VERSION,
        packs: [
          {
            name: "demo-pack",
            version: "1.0.0",
            source: {
              type: "npm",
              package: "demo-pack",
              version: "1.0.0",
              integrity: `sha512-${"A".repeat(86)}==`,
              registry,
            },
            coverage_areas: [],
            invariants: [],
          },
        ],
        publisher_id: "publisher",
      }
      const signature = signPackIndex(index, { publisherId: "publisher", privateKeyPem, at: AT })
      const parsed = PackIndexSchema.parse(JSON.parse(JSON.stringify({ ...index, signature })))
      expect(parsed).toStrictEqual({ ...index, signature })
      verifyPackIndexSignature(parsed, {
        authorizedIndexPublisherKeys: new Map([["publisher", publicKeyPem]]),
        makeError: (message) => new Error(message),
      })
    },
  )

  test.each(["", "not a url", "registry.example"])("rejects registry %j", (registry) => {
    expect(NpmPackSourceSchema.shape.registry.safeParse(registry).success).toBe(false)
  })
})
