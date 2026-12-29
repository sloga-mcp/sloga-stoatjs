import type { DataMessageSend } from "stoat-api";

import type { Channel } from "./Channel.js";
import type { Message } from "./Message.js";

/**
 * An E2EE envelope delivered to this device (mirrors the server's
 * `E2EEMessage` event payload).
 */
export type E2EEEnvelope = {
  id: string;
  recipient_user_id: string;
  recipient_device_id: string;
  sender_user_id: string;
  sender_device_id: string;
  protocol_version: number;
  sequence: number;
  ciphertext: string;
  /**
   * Content discriminator. Absent or `olm` for text envelopes; `mls_commit` /
   * `mls_welcome` for the media-E2EE MLS handshake envelopes (slice 6), which
   * additionally carry `group_id` + `epoch`. The server has stamped this on
   * every envelope since slice 6.1 (defaults to `olm` for legacy rows).
   */
  content_type?: "olm" | "mls_commit" | "mls_welcome" | "mls_ctl";
  /** MLS group id (mls_* content only) */
  group_id?: string;
  /** MLS epoch this envelope establishes (mls_* content only) */
  epoch?: number;
  /**
   * Commit declarations (protected-channel text groups, design 8.1). The
   * device that committed; passed through as absent when absent (native
   * decides).
   */
  committer?: E2EEMemberDevice;
  /** Devices the commit adds (absent = none) */
  added?: E2EEMemberDevice[];
  /** Devices the commit removes (absent = none) */
  removed?: E2EEMemberDevice[];
  /** Rejoin intents the commit honours (absent = none) */
  rejoin_intents?: E2EERejoinIntent[];
  /**
   * The server's advisory reason for each removed device (S2, Text commits
   * only; absent = none). Passed through as received: native decides.
   */
  removed_reasons?: E2EERemovedReason[];
  /**
   * The sender posted this envelope to the control route (a receipt or a
   * delete), so the server sent no push for it. Unauthenticated routing
   * metadata set by the server path: never decide anything about the
   * envelope from it. Absent on every other envelope.
   */
  control?: boolean;
};

/**
 * The server's advisory reason for one device a Text commit removed. The
 * server is untrusted here; an unknown `reason` is passed through and the
 * native layer maps it to its own `Unknown`.
 */
export type E2EERemovedReason = {
  user_id: string;
  device_id: string;
  reason:
    | "own_user"
    | "pending_removal"
    | "off_list"
    | "revoked"
    | "rejoin"
    | "pending_device"
    | "idle"
    | (string & {});
};

/**
 * A member device named in an MLS commit declaration.
 */
export type E2EEMemberDevice = {
  user_id: string;
  device_id: string;
};

/**
 * A signed join intent declared by a commit (`rejoin_intents`).
 */
export type E2EERejoinIntent = {
  group_id: string;
  channel_id: string;
  user_id: string;
  device_id: string;
  key_package_ref: string;
  signature: string;
  /** Text join payload only (S2, v2 lists): the signed generation */
  generation?: number;
  /** Text join payload only (S2, v2 lists): the signed issue time (ms) */
  issued_at?: number;
};

/**
 * E2EE events forwarded to the adapter (see `E2EEAdapter.onEvent`).
 */
export type E2EEServerEvent =
  | ({ type: "E2EEMessage" } & E2EEEnvelope)
  // `split_from`: the device this one was split from ("make this a separate
  // device"). Only on the owner's private topic, never to peers.
  | {
      type: "E2EEDeviceCreate";
      user_id: string;
      device_id: string;
      split_from?: string;
    }
  | { type: "E2EEDeviceDelete"; user_id: string; device_id: string }
  | { type: "E2EEChallenge"; nonce: string }
  // `reason` is set only on a refused claim. Treat unknown values as absent.
  | {
      type: "E2EEClaimResult";
      device_id: string;
      accepted: boolean;
      reason?: "held_elsewhere" | "removed" | (string & {});
    }
  // Media E2EE (MLS, slice 6). Fanned out on the recipient user's private
  // topic like E2EEMessage; the adapter routes them to the active call
  // session. `MlsJoinRequested` is the admit trigger; `MlsCommit` /
  // `MlsWelcome` wrap an MLS handshake envelope (queue-first, so dedup by
  // envelope ULID and order per group by consecutive epoch).
  | {
      type: "MlsJoinRequested";
      group_id: string;
      channel_id: string;
      user_id: string;
      device_id: string;
      key_package_ref: string;
      signature: string;
      /** The intent came from a device that is ALREADY a member: its leaf
       * is stale (local state wiped) and verifying members should REMOVE it
       * so the device's next normal intent can be admitted. Optional — an
       * older server never sends it. */
      rejoin?: boolean;
      /** Text join payload only (S2, v2 lists): the signed generation.
       * Absent on Call intents and S1 intents. */
      generation?: number;
      /** Text join payload only (S2, v2 lists): the signed issue time
       * (ms). Absent on Call intents and S1 intents. */
      issued_at?: number;
    }
  | ({ type: "MlsCommit" } & E2EEEnvelope)
  | ({ type: "MlsWelcome" } & E2EEEnvelope)
  // An MLS application-message envelope (the §3.4 downgrade ctl-announce,
  // slice 6.5). Same ULID-dedup contract as MlsCommit but NO epoch
  // ordering — a ctl must never park the per-group drain.
  | ({ type: "MlsCtl" } & E2EEEnvelope)
  // Protected channels (S2, design 7.5): a protected channel's seats or
  // Text group changed. Published on the channel topic with no user ids.
  // `scope` names what to refetch: `seats` | `text_group` | `history` (S4:
  // the history links changed); the client ignores unknown items. A
  // refetch hint only, never a security input.
  | { type: "ProtectedChannelChanged"; id: string; scope: string[] };

/**
 * Client messages the adapter may send over the events connection.
 */
export type E2EEClientMessage =
  | { type: "E2EERequestChallenge"; device_id: string }
  | { type: "E2EEProveDevice"; device_id: string; signature: string }
  | { type: "E2EEAck"; ids: string[] };

/**
 * Message-send data extended with prepared encrypted attachments: local
 * ids returned by `prepareDraftAttachments`, whose refs (blob id, per-file
 * key, digest, name, mime, size) travel INSIDE the envelope ciphertext.
 * Never serialized to the plaintext message route.
 */
export type E2EEDataMessageSend = DataMessageSend & {
  e2eeAttachments?: string[];
};

/**
 * The data of a protected send, as handed to `handleProtectedSend`.
 * `protectedFiles` are native local ids of files already encrypted for this
 * channel, in envelope order; refs, keys and digests stay in native.
 */
export type ProtectedSendData = Pick<
  DataMessageSend,
  "content" | "replies" | "flags"
> & {
  protectedFiles?: string[];
};

/**
 * What `Channel.sendMessage` takes. `protectedFiles` is for protected
 * channels only: any other channel throws `ProtectedFieldRefusedClient`
 * before any request.
 */
export type ChannelSendData = E2EEDataMessageSend & {
  protectedFiles?: string[];
};

/**
 * A file staged on a draft, as handed to `prepareDraftAttachments`.
 */
export type E2EEDraftFile = {
  file: File;
  /** Upload progress callback (0..1) */
  onProgress?: (fraction: number) => void;
};

/**
 * Bridge between the client and a native E2EE layer (the Tauri desktop
 * shell, or Android's uniffi binding). Key material NEVER crosses this
 * interface — the adapter talks to the native layer over IPC and only
 * public keys, ciphertext and decrypted-for-display content move through.
 *
 * Set `client.e2ee` on platforms that have a native layer; leave it unset
 * on the web, where E2EE routes are additionally refused server-side.
 */
export interface E2EEAdapter {
  /**
   * Handle a direct-message send — THE single choke point for the
   * plaintext-downgrade surface (invariants 1–3). Called by
   * `Channel.sendMessage` for every DM before the plaintext path.
   *
   * MUST return `null` if and ONLY if the native layer's send-mode decision
   * is `plaintext` (a never-encrypted conversation with a never-pinned
   * peer) — the caller then proceeds with the ordinary message path.
   *
   * For a plaintext-mode conversation whose peer ADVERTISES E2EE opt-in
   * (`User.e2eeEnabled`), the adapter should first attempt a sender-initiated
   * upgrade: fetch + verify the peer's key bundle and deliver this message
   * encrypted (establishing the sticky encrypted state). The advertisement is
   * an upgrade trigger only — if the peer turns out to have no verified keys,
   * the conversation remains plaintext exactly as if never advertised (no
   * pins are created), and `null` is returned. Once ANY state was pinned by
   * the attempt, failures are hard errors like the encrypt-mode path.
   *
   * For an encrypt-mode conversation this either delivers the message
   * end-to-end encrypted and returns the local echo, or THROWS. It never
   * returns `null` on failure: a bundle-fetch error, key revocation or
   * identity change mid-send is a hard, user-visible error — never an
   * automatic plaintext fallback.
   */
  handleDirectMessageSend(
    channel: Channel,
    data: E2EEDataMessageSend,
  ): Promise<Message | null>;

  /**
   * Device-local decrypted history for an E2EE conversation, or `null`
   * when the conversation is in plaintext mode (server history applies —
   * the local store is the ONLY history for E2EE DMs). Only `before` and
   * `limit` are meaningful for the local store; other query params yield
   * an empty page.
   */
  fetchLocalHistory(
    channel: Channel,
    params?: { limit?: number; before?: string },
  ): Promise<Message[] | null>;

  /**
   * Whether a message id is one the native layer decrypted and injected
   * locally (i.e. genuinely end-to-end encrypted). This is the ONLY trusted
   * source of a message's encrypted-ness — never a message flag, which the
   * server controls and could forge to fake a lock or mislabel a report.
   */
  isEncryptedMessage(id: string): boolean;

  /**
   * Whether a direct message is a plain conversation on this device, for
   * message status. Only an exact `true` lets the client report delivered
   * and opened for it on the plain routes; a missing method, `undefined`
   * (not known yet) or `false` sends nothing. Without an adapter every
   * direct message counts as plain.
   *
   * Answer `true` only for a conversation none of whose ids can be an
   * envelope id: the conversation-order seed puts envelope ids into
   * `lastMessageId` that `isEncryptedMessage` does not vouch for yet, and
   * the plain routes must never be sent one.
   * @param channelId Direct message channel id
   */
  isPlainConversation?(channelId: string): boolean | undefined;

  /**
   * Fail-closed gate at the shared upload/send chokepoint (slice 3.5) —
   * EVERY caller that sends a draft (composer, retry, future callers) MUST
   * route its staged files through here BEFORE any plaintext byte reaches
   * the ordinary Autumn upload path.
   *
   * Decides from native local truth:
   * - plaintext-mode conversation (or non-DM / no adapter reachable
   *   verdict of plaintext): returns `null` — the caller proceeds with the
   *   ordinary plaintext upload path.
   * - encrypt mode: encrypts every file natively (per-file random key),
   *   uploads the CIPHERTEXT to the opaque-blob route, and returns the
   *   prepared local ids for `e2eeAttachments`. Plaintext never leaves the
   *   device. Throws on any failure — never a plaintext fallback.
   * - blocked (peer identity change pending) or an unverifiable native
   *   state: THROWS, even for text-only drafts.
   *
   * Called with no files it still performs the blocked/verifiability check
   * (and returns `null`), preserving the early fail-closed gate.
   */
  prepareDraftAttachments(
    channel: Channel,
    items: E2EEDraftFile[],
  ): Promise<string[] | null>;

  /**
   * Handle a GROUP-channel send (slice 5). The single choke point for group
   * plaintext-downgrade, mirroring `handleDirectMessageSend`: returns `null`
   * ONLY when the native group send-mode verdict is `plaintext` (the group
   * was never encrypted). For an encrypted group this delivers the message
   * end-to-end to the pinned roster or THROWS — never a silent plaintext
   * fallback. There is no group sender-initiated upgrade: a group becomes
   * encrypted only via the explicit `enableGroupEncryption` action.
   */
  handleGroupMessageSend(
    channel: Channel,
    data: E2EEDataMessageSend,
  ): Promise<Message | null>;

  /**
   * An E2EE event arrived on the events connection (envelope push,
   * device-list change, claim challenge/result).
   */
  onEvent(event: E2EEServerEvent): void;

  // Protected channels (S1). All optional: an adapter without them makes
  // every protected send throw `ProtectedChannelUnavailable`, and nothing
  // else changes.

  /**
   * Send to a protected channel: THE choke point for protected sends,
   * called by `Channel.sendMessage` for every send to a protected or pinned
   * text channel. Encrypts natively and delivers, or THROWS. Never resolves
   * `null` and never falls back to plaintext. The SDK has already refused
   * attachments, stickers, embeds, masquerade and interactions, and passes
   * `protectedFiles` (S3) as given; the adapter checks it. The adapter, not
   * the SDK, owns `Idempotency-Key` handling (`idempotencyKey` is the
   * Draft/outbox key).
   */
  handleProtectedSend?(
    channel: Channel,
    data: ProtectedSendData,
    idempotencyKey: string,
  ): Promise<Message>;

  /**
   * A live `Message` event for a protected row was stored (server text
   * already stripped). The adapter decrypts it into its own view.
   */
  onProtectedMessage?(message: Message): void;

  /**
   * Protected rows were fetched (history, single fetch, search). Fire and
   * forget: the rows are stored stripped; the adapter decrypts them.
   */
  decryptProtectedHistory?(channel: Channel, messages: Message[]): void;

  /**
   * The server lowered or omitted `protected` for a channel this device has
   * pinned protected (an explicit `protected: false`, or a full channel
   * object without `protected: true`). The pin keeps it protected locally.
   */
  onProtectedFlagStripped?(channelId: string): void;

  /**
   * A channel was seen with `protected: true` (Ready, ChannelCreate,
   * ChannelUpdate, or a full refetch); it is now pinned.
   */
  onChannelProtected?(channelId: string): void;
}

export {
  PROTECTED_REFUSED_SEND_FIELDS,
  PROTECTED_STRIPPED_FIELDS,
  ProtectedChannelEditRefused,
  ProtectedChannelUnavailable,
  ProtectedFieldRefusedClient,
} from "../lib/protected.js";
export type {
  DataProtectedSend,
  EncryptedPayload,
  ProtectedRefusedField,
  ProtectedRefusedSendField,
  ProtectedStrippedField,
} from "../lib/protected.js";
export { ProtectedPinSet } from "../lib/protectedPins.js";
export type { ProtectedPinStorage } from "../lib/protectedPins.js";
export { ProtectedServerPins } from "../lib/protectedServerPins.js";
export type {
  NativeServerPins,
  ProtectedServerGate,
} from "../lib/protectedServerPins.js";
