/**
 * Encrypted-only chats: the plain-write kinds and the error an installed
 * guard throws to refuse one.
 *
 * Pure: no Client, Solid or storage imports, so specs load it directly.
 */

/**
 * What a plain (not end-to-end encrypted) write into a channel is about to
 * do. Passed to `Client.plainWriteGuard`.
 */
export type PlainWriteKind =
  | "send"
  | "edit"
  | "forward"
  | "schedule"
  | "poll"
  | "softres"
  | "interaction"
  | "roll"
  | "upload"
  | "captions"
  | "watch";

/**
 * Plain writes that only a server can refuse: they are checked against
 * Protected servers and are not part of the encrypted-only rules of private
 * chats, where they go on as before.
 */
export const SERVER_WRITE_KINDS = [
  "webhook",
  "search",
  "thread",
  "post",
  "follow",
  "crosspost",
  "annotation",
  "calendar",
] as const;

export type ServerWriteKind = (typeof SERVER_WRITE_KINDS)[number];

/** Every kind of plain write a guard may be asked about. */
export type GuardedWriteKind = PlainWriteKind | ServerWriteKind;

/**
 * Whether a kind is one of {@link SERVER_WRITE_KINDS}.
 * @param kind Kind of write
 */
export function isServerWriteKind(
  kind: GuardedWriteKind,
): kind is ServerWriteKind {
  return (SERVER_WRITE_KINDS as readonly string[]).includes(kind);
}

/**
 * `EncryptedOnlyBlockedError.reason` for a plain write into a Protected
 * server, or into a channel that may belong to one.
 */
export const PROTECTED_SERVER_REASON = "protected-server";

/**
 * `EncryptedOnlyBlockedError.reason` for a plain write into any server while
 * this device's own list of Protected servers has not been read yet.
 */
export const SERVER_CHECKING_REASON = "server-checking";

/**
 * Thrown by an installed `Client.plainWriteGuard` to refuse a plain write.
 * The SDK makes no request once it is thrown.
 */
export class EncryptedOnlyBlockedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "EncryptedOnlyBlockedError";
    this.reason = reason;
  }
}
