import { assignmentEndExclusive } from '@alga-psa/shared/billingClients/assignmentEndBoundary';
import { CADENCE_ANCHORS, type CadenceAnchor } from '@alga-psa/types';
import { addDaysToDateOnly, toDateOnly } from './dateOnly';

/**
 * Client-safe (no database imports): the per-line coverage window shared by
 * billing, the simulator projection and the simulator's client-side rate
 * display.
 */

/** Normalizes a date-ish value (Date, ISO timestamp, date-only) to a valid `YYYY-MM-DD`. */
export const normalizeContractLineDate = toDateOnly;

export interface ContractLineBillingWindow {
  /**
   * Cadence anchor. The contract assignment start by default (contract
   * anniversary). With `cadenceAnchor: 'line'` it is the effective line start
   * (contract line schedule). The engine and the service-period materializer
   * resolve it through `resolveContractCadenceAnchorStart` so both derive the
   * same period boundaries.
   */
  anchorStart: string | null;
  /** Effective coverage start: the later of the assignment and line starts. */
  coverageStart: string | null;
  /** Inclusive last billed day (`coverageEndExclusive - 1`), for charge rows. */
  inclusiveEnd: string | null;
  /** Half-open exclusive end used for activity/settlement windows. */
  coverageEndExclusive: string | null;
}

/**
 * Normalizes a stored cadence anchor. A missing value (null/undefined, legacy
 * rows) is the assignment anchor; any other value outside CADENCE_ANCHORS is a
 * violated assumption and throws rather than silently billing on the contract
 * anniversary.
 */
export function normalizeCadenceAnchor(value: unknown): CadenceAnchor {
  if (value === null || value === undefined) return 'assignment';
  if ((CADENCE_ANCHORS as readonly unknown[]).includes(value)) return value as CadenceAnchor;
  throw new Error(
    `Unknown contract line cadence_anchor ${JSON.stringify(value)}; expected one of ${CADENCE_ANCHORS.join(', ')}`,
  );
}

/**
 * Resolves the date contract-owned cadence periods are anchored on.
 *
 * - 'assignment' (default): the client contract assignment start.
 * - 'line': the line's effective start, i.e. the later of the assignment and
 *   line starts (a null line start inherits the assignment start).
 */
export function resolveContractCadenceAnchorStart(input: {
  assignmentStart: unknown;
  lineStart?: unknown;
  cadenceAnchor?: unknown;
}): string | null {
  const assignmentStart = normalizeContractLineDate(input.assignmentStart);
  if (normalizeCadenceAnchor(input.cadenceAnchor) !== 'line') {
    return assignmentStart;
  }
  const lineStart = normalizeContractLineDate(input.lineStart);
  if (lineStart && assignmentStart) {
    return lineStart > assignmentStart ? lineStart : assignmentStart;
  }
  return lineStart ?? assignmentStart;
}

/**
 * Resolves the billing window for one contract line.
 *
 * Assignment end dates include their last day; authored line ends are exclusive.
 * Convert the assignment to `[start, end + 1 day)` before intersecting, matching the recurring service-period
 * materializer (`clipRecurringCandidatesToObligationBounds`), so the derived
 * engine path and the persisted path agree at the boundary. A null line bound
 * inherits the assignment bound. `inclusiveEnd` is the last billed day for
 * display/charge rows (`coverageEndExclusive - 1`).
 */
export function resolveContractLineBillingWindow(
  assignment: { start_date?: unknown; end_date?: unknown },
  line: { start_date?: unknown; end_date?: unknown; cadence_anchor?: unknown },
): ContractLineBillingWindow {
  const assignmentStart = normalizeContractLineDate(assignment.start_date);
  const assignmentEnd = assignmentEndExclusive(normalizeContractLineDate(assignment.end_date));
  const lineStart = normalizeContractLineDate(line.start_date);
  const lineEnd = normalizeContractLineDate(line.end_date);

  const coverageStart = lineStart && assignmentStart
    ? (lineStart > assignmentStart ? lineStart : assignmentStart)
    : (lineStart ?? assignmentStart);

  const coverageEndExclusive = assignmentEnd && lineEnd
    ? (lineEnd < assignmentEnd ? lineEnd : assignmentEnd)
    : (lineEnd ?? assignmentEnd);

  return {
    anchorStart: resolveContractCadenceAnchorStart({
      assignmentStart,
      lineStart,
      cadenceAnchor: line.cadence_anchor,
    }),
    coverageStart,
    inclusiveEnd: coverageEndExclusive
      ? addDaysToDateOnly(coverageEndExclusive, -1)
      : null,
    coverageEndExclusive,
  };
}

