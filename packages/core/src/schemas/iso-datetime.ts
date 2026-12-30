import { z } from "zod"

/**
 * ISO 8601 datetime strings, with the accepted forms pinned here rather than
 * taken from zod's `.datetime()`.
 *
 * Timestamps sit inside records that outlive a dependency upgrade: event logs,
 * and signed manifests, badges and indexes. zod 4 narrowed `.datetime()` — it
 * rejects an offset without a colon (`+0530`) and a time without seconds
 * (`10:00Z`), both of which zod 3 accepted. Because the event-log reader parses
 * every line, one such timestamp would make a whole existing log unreadable. So
 * this is zod 3.25's grammar, which releases before 0.7 ran on, and a zod upgrade
 * cannot move it (ADR-0043).
 *
 * Internal to core: not re-exported from the package index.
 */
const DATE =
  "(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29" +
  "|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])" +
  "|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)" +
  "|02-(?:0[1-9]|1\\d|2[0-8])))"
const TIME = "(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?"

const UTC_PATTERN = new RegExp(`^${DATE}T${TIME}Z$`)
const OFFSET_PATTERN = new RegExp(`^${DATE}T${TIME}(?:Z|[+-]\\d{2}:?\\d{2})$`)

/** A datetime that must be UTC (`Z`). */
export const utcDateTime = () => z.string().regex(UTC_PATTERN, "Invalid datetime")

/** A datetime that is UTC (`Z`) or carries a numeric offset. */
export const offsetDateTime = () => z.string().regex(OFFSET_PATTERN, "Invalid datetime")
