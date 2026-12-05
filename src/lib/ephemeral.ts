import type { DataMessageSend } from "stoat-api";

/**
 * Timer asked for on a send: the server deletes the message `ttl_s` seconds
 * after it is sent. Only 1:1 direct messages take it; the server refuses it
 * elsewhere and checks the range itself.
 */
export type MessageEphemeralSend = {
  /** Seconds until the server deletes the message; a positive integer */
  ttl_s: number;
};

/**
 * Message-send data with the optional disappearing timer. `ephemeral` is not
 * in the pinned stoat-api types.
 */
export type DataMessageSendWithEphemeral = DataMessageSend & {
  ephemeral?: MessageEphemeralSend;
};

/**
 * The `ephemeral` object of a message on the wire: when the server will
 * delete it. Absent on ordinary messages.
 */
export type MessageEphemeralWire = {
  expires_at?: string | null;
};

/**
 * Read the deletion time from a wire `ephemeral` value. Only an object whose
 * `expires_at` is a string that parses gives a date: `new Date(null)` and
 * `new Date(0)` are 1970, which would show the message as long gone.
 * @param value Wire `ephemeral`, as received
 * @returns When the server will delete the message, or `undefined`
 */
export function parseEphemeralExpiresAt(value: unknown): Date | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const expiresAt: unknown = (value as { expires_at?: unknown }).expires_at;
  if (typeof expiresAt !== "string" || expiresAt === "") return undefined;
  const date = new Date(expiresAt);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Throw unless a send's `ephemeral` is an object whose `ttl_s` is a positive
 * integer. A bad timer is refused, never dropped: dropping it would send a
 * message that does not disappear. The range is the server's to check.
 * @param value The `ephemeral` the caller passed
 */
export function assertEphemeralSendable(value: unknown): void {
  const ttl: unknown =
    typeof value === "object" && value !== null
      ? (value as { ttl_s?: unknown }).ttl_s
      : undefined;
  if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0) {
    throw new TypeError("ephemeral.ttl_s must be a positive integer");
  }
}
