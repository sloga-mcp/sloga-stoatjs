/**
 * Message status of a 1:1 direct message (delivered / opened marks).
 *
 * The pointers are the OTHER person's: how far their apps received
 * (`deliveredTo`) and opened (`openedTo`) the channel. Both are message ids
 * the server bounded to the channel; they are only ever compared by ULID
 * order. While `enabled` is false there are no pointers at all.
 */
export type DirectMessageStatus = {
  /**
   * Whether message status is on between the two people: both have it on,
   * neither is a bot, neither blocked the other, and the server has the
   * feature on
   */
  enabled: boolean;
  /** Newest message id the other person's apps received (enabled only) */
  deliveredTo?: string;
  /** Newest message id the other person opened (enabled only) */
  openedTo?: string;
};

/**
 * How many direct messages the Ready pass reports delivered for: the ones
 * with the newest server `last_message_id`. Every report is one request and
 * can publish one event to the other person, and every client of a restarted
 * server reconnects at once, so the pass is bounded. 20 covers the direct
 * messages a person is actually waiting on after a phone wakes or a laptop
 * reconnects; an older unread one gets its pointer when it is opened (the
 * opened report lifts delivered) or its next message arrives.
 */
export const READY_DELIVERED_LIMIT = 20;

/**
 * Gap between the Ready pass's reports, after the usual 1.5 s window: the
 * 20 requests spread over about 5 s instead of one tick.
 */
export const READY_DELIVERED_STAGGER_MS = 250;

/**
 * How many envelope ids a channel remembers so it never reports one on the
 * plain routes (see `Channel.noteEncryptedMessage`). One conversation-order
 * seed per ready plus each decrypted message of the session; past it the
 * lowest ids go, and `lastMessageId` only ever holds the highest.
 */
export const ENVELOPE_ID_LIMIT = 512;

/**
 * Whether an API error body is the server saying message status is off
 * (`FeatureDisabled { feature: "message_status" }`)
 * @param error Parsed error body
 */
export function isMessageStatusDisabledError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const body = error as { type?: unknown; feature?: unknown };
  return body.type === "FeatureDisabled" && body.feature === "message_status";
}

/** 26 uppercase Crockford base32 characters, first one at most `7` */
const RE_ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Whether a value is shaped like a message id, so it can be ordered against
 * other ids by plain string comparison (the server's own order).
 * @param id Candidate pointer
 */
export function isStatusPointer(id: unknown): id is string {
  return typeof id === "string" && RE_ULID.test(id);
}

/**
 * The later of a stored pointer and an incoming one, by ULID order. An
 * incoming value that is not shaped like a message id is ignored.
 * @param stored Stored pointer, if any
 * @param incoming Incoming pointer, if any
 */
export function laterStatusPointer(
  stored: string | undefined,
  incoming: unknown,
): string | undefined {
  if (!isStatusPointer(incoming)) return stored;
  if (stored === undefined) return incoming;
  return incoming > stored ? incoming : stored;
}

/**
 * Merge an incoming status into the stored one.
 *
 * - `enabled: false` clears both pointers.
 * - `enabled: true` over a stored enabled status moves each pointer forward
 *   only; over an absent or disabled one it starts from the incoming
 *   pointers alone.
 * - Pointers not shaped like message ids are dropped.
 * @param stored Stored status, if any
 * @param incoming Incoming status
 * @returns The new status, or `undefined` when nothing changes
 */
export function mergeDirectMessageStatus(
  stored: DirectMessageStatus | undefined,
  incoming: DirectMessageStatus,
): DirectMessageStatus | undefined {
  if (incoming.enabled !== true) {
    if (
      stored?.enabled === false &&
      stored.deliveredTo === undefined &&
      stored.openedTo === undefined
    ) {
      return undefined;
    }

    return { enabled: false };
  }

  const base = stored?.enabled === true ? stored : undefined;
  const deliveredTo = laterStatusPointer(
    base?.deliveredTo,
    incoming.deliveredTo,
  );
  const openedTo = laterStatusPointer(base?.openedTo, incoming.openedTo);

  if (base && base.deliveredTo === deliveredTo && base.openedTo === openedTo) {
    return undefined;
  }

  const next: DirectMessageStatus = { enabled: true };
  if (deliveredTo !== undefined) next.deliveredTo = deliveredTo;
  if (openedTo !== undefined) next.openedTo = openedTo;
  return next;
}
