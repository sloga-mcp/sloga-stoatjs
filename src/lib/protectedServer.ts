/**
 * Protected servers: what their routes answer and take. stoat-api predates
 * them, so the shapes are declared here, as the server serializes them: a
 * field marked optional is left out when there is nothing to say.
 *
 * All of it is the server's word. It can lower what an app shows or give it
 * work to do; it never proves that anything is encrypted.
 */

/**
 * Header a seat list write sends when the app knows it is for a channel of a
 * Protected server and shows what the server's own check needs shown. Pass
 * it as `headers` of the request.
 */
export const PROTECTED_SERVER_HEADERS: Readonly<Record<string, string>> = {
  "X-Protected-Server": "1",
};

export type ProtectedServerModeData = "ordinary" | "protected";

/** State of the grant. Only `active` lets everything work. */
export type ProtectedServerGrantState =
  | "active"
  | "grace"
  | "frozen"
  | "expired"
  | "terminated"
  | "ending";

/**
 * One protected text channel as one member sees it. Everything after
 * `self_seated` is there for a seated member only.
 */
export type ProtectedChannelStateData = {
  channel_id: string;
  /** Open text group; absent without one */
  group_id?: string;
  generation?: number;
  epoch?: number;
  /** Version of the newest seat list; absent when none is stored */
  list_version?: number;
  self_seated: boolean;
  /** Users whose devices must be removed before anyone is added */
  pending_removals?: { user_id: string; created_at: string }[];
  /** Single devices that must be removed */
  pending_device_removals?: {
    user_id: string;
    device_id: string;
    created_at: string;
  }[];
  /** The device that signed the newest list is lost; absent when it isn't */
  signer_lost?: {
    user_id: string;
    device_id: string;
    cause: "device_revoked" | "account_unavailable";
    at: string;
  };
  /** Devices of seated users asking to be let in */
  join_requests?: {
    user_id: string;
    device_id: string;
    generation?: number;
    key_package_ref: string;
    signature: string;
    issued_at?: number;
    created_at: string;
    rejoin: boolean;
  }[];
};

/** `GET /servers/<id>/protected_state` */
export type ProtectedServerStateData = {
  server_id: string;
  mode: ProtectedServerModeData;
  /** Absent while nothing was ever granted */
  state?: ProtectedServerGrantState;
  /**
   * What became of the messages, only while `state` is `expired` or
   * `terminated`; absent = nothing is known about that
   */
  messages?: "deleting" | "deleted";
  slot_cap?: number;
  slots_used?: number;
  device_cap?: number;
  /** Whether the caller is seated in at least one of the channels */
  self_seated: boolean;
  /** Whether the owner has a Sloga staff account; absent = can't tell */
  owner_staff?: boolean;
  channels?: ProtectedChannelStateData[];
  /** Channels nothing is known about; absent when there are none */
  unreadable_channels?: string[];
};

/** `GET /servers/<id>/protected_members` */
export type ProtectedServerMembersData = {
  slots: { user_id: string; channels: string[]; cooldown_until?: string }[];
  /** Open requests for a seat, the oldest first */
  requests: { user_id: string; at: string }[];
  /** There are more requests: send this as `after`. Absent after the last */
  next_requests?: string;
};

/** `POST /servers/<id>/protected_channels/reserve` */
export type ProtectedChannelReservation = {
  channel_id: string;
  expires_at: string;
};

/** A text and the signature over exactly that text */
type SignedBody = { body: string; signature: string };

/** `POST /servers/<id>/protected_channels` body */
export type DataCreateProtectedChannel = {
  /** The reserved id */
  channel_id: string;
  name: string;
  description?: string;
  nsfw?: boolean;
  /** The signed first seat list, as `PUT /channels/<id>/protect` takes it */
  protect: {
    seat_list: SignedBody & {
      signer_device_id: string;
      handover?: SignedBody;
      authority?: SignedBody;
    };
    wipe_history?: boolean;
  };
};
