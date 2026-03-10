import { describe, expect, it } from "vitest";

import { buildPhase2RollbackStatements } from "../../src/scripts/rollback-phase2.js";
import { assertStrictlyIncreasingCursorSeq, isPgUniqueViolation } from "../../src/scripts/smoke-phase2.js";
import { formatScriptError } from "../../src/scripts/script-utils.js";

describe("phase 2 script helpers", () => {
  it("builds rollback statements for Phase 2 database objects", () => {
    expect(buildPhase2RollbackStatements()).toEqual([
      'DROP TABLE IF EXISTS "outbound_messages" CASCADE',
      'DROP TABLE IF EXISTS "incoming_events" CASCADE',
      'DROP SEQUENCE IF EXISTS "incoming_events_cursor_seq" CASCADE',
      expect.stringContaining('DELETE FROM "drizzle"."__drizzle_migrations"')
    ]);
  });

  it("detects unique-constraint violations by code and constraint name", () => {
    const error = Object.assign(new Error("duplicate key"), {
      code: "23505",
      constraint: "outbound_messages_tenant_id_client_message_id_unique"
    });

    expect(isPgUniqueViolation(error, "outbound_messages_tenant_id_client_message_id_unique")).toBe(true);
    expect(isPgUniqueViolation(error, "incoming_events_tenant_id_event_id_unique")).toBe(false);
    expect(isPgUniqueViolation(new Error("other"), "outbound_messages_tenant_id_client_message_id_unique")).toBe(
      false
    );
  });

  it("detects unique-constraint violations when the constraint appears in the message only", () => {
    const error = Object.assign(
      new Error('duplicate key value violates unique constraint "outbound_messages_tenant_id_client_message_id_unique"'),
      {
        code: "23505"
      }
    );

    expect(isPgUniqueViolation(error, "outbound_messages_tenant_id_client_message_id_unique")).toBe(true);
  });

  it("detects unique-constraint violations nested under a Drizzle query error cause", () => {
    const cause = Object.assign(
      new Error('duplicate key value violates unique constraint "outbound_messages_tenant_id_client_message_id_unique"'),
      {
        code: "23505",
        constraint: "outbound_messages_tenant_id_client_message_id_unique"
      }
    );
    const error = new Error("Failed query", { cause });

    expect(isPgUniqueViolation(error, "outbound_messages_tenant_id_client_message_id_unique")).toBe(true);
  });

  it("accepts strictly increasing cursor sequences", () => {
    expect(() => assertStrictlyIncreasingCursorSeq([1n, 2n, 3n])).not.toThrow();
  });

  it("throws when cursor sequences stop increasing", () => {
    expect(() => assertStrictlyIncreasingCursorSeq([1n, 1n])).toThrowError(
      "cursor_seq values must be strictly increasing"
    );
    expect(() => assertStrictlyIncreasingCursorSeq([2n, 1n])).toThrowError(
      "cursor_seq values must be strictly increasing"
    );
  });

  it("formats nested script errors including causes", () => {
    const rootCause = new Error("connect ECONNREFUSED");
    const wrapped = new Error("Failed query", { cause: rootCause });

    expect(formatScriptError(wrapped)).toBe("Failed query: connect ECONNREFUSED");
    expect(formatScriptError("plain")).toBe("plain");
  });

  it("formats aggregate errors using nested connection messages", () => {
    const aggregateError = new AggregateError(
      [new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")],
      ""
    );

    expect(formatScriptError(aggregateError)).toBe(
      "connect ECONNREFUSED ::1:5432: connect ECONNREFUSED 127.0.0.1:5432"
    );
  });
});
