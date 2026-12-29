/**
 * Client-wide, one-way list of the servers this device has seen Protected,
 * with a one-way channel -> server memory. A server on it stays Protected
 * for this client whatever the server says later. There is deliberately no
 * `remove`.
 *
 * Stored per user in `localStorage`, under `protected-server-pins:<userId>`
 * (an array of server ids) and `protected-server-channels:<userId>` (an
 * object of channel id to server id, for channels of listed servers only).
 *
 * As with `ProtectedPinSet`, being listed is a fact about the server on this
 * device, not about the signed-in account: `has` and `serverOf` answer from
 * every account's stored lists and a change of user never empties them.
 * Writes stay per account, and `all` lists the loaded account's only.
 *
 * Another tab that lists a server is heard through the `storage` event.
 *
 * Shells with a native store hold a second list there. Until that list has
 * been read once, `gate` is `"checking"`: no server is known to be ordinary
 * yet, and plain writes into every server wait.
 */
import type { Accessor, Setter } from "solid-js";
import { batch, createSignal, untrack } from "solid-js";

import { ReactiveMap } from "@solid-primitives/map";
import { ReactiveSet } from "@solid-primitives/set";

import {
  type ProtectedPinStorage,
  parseProtectedPins,
} from "./protectedPins.js";

const SERVERS_KEY_PREFIX = "protected-server-pins:";
const CHANNELS_KEY_PREFIX = "protected-server-channels:";

/**
 * Storage key for a user's Protected servers.
 * @param userId User id
 */
export function protectedServerPinsKey(userId: string): string {
  return `${SERVERS_KEY_PREFIX}${userId}`;
}

/**
 * Storage key for the channels of a user's Protected servers.
 * @param userId User id
 */
export function protectedServerChannelsKey(userId: string): string {
  return `${CHANNELS_KEY_PREFIX}${userId}`;
}

/**
 * What the native store answered: the servers it holds and their channels,
 * or `"unavailable"` when it can't be read on this device.
 */
export type NativeServerPins =
  | { serverIds: string[]; channels: [channelId: string, serverId: string][] }
  | "unavailable";

/**
 * Whether plain writes into servers wait for the native list.
 */
export type ProtectedServerGate = "checking" | "open";

/** What sends `storage` events: the window, in a page. */
type StorageEvents = {
  addEventListener(name: "storage", listener: StorageListener): void;
  removeEventListener(name: "storage", listener: StorageListener): void;
};
type StorageListener = (event: { key?: string | null }) => void;

export type ProtectedServerPinsOptions = {
  /** Storage to persist into; defaults to `localStorage` */
  storage?: ProtectedPinStorage;
  /** Tells of writes by other tabs; defaults to the page, if there is one */
  events?: StorageEvents;
  /**
   * Whether this shell can hold a native list, so `gate` starts
   * `"checking"`; asked of the page by default
   */
  native?: boolean;
  /**
   * The server the held object of a channel names, if a channel object is
   * held. With it, `bindChannel` takes nothing else.
   */
  heldServerOf?: (channelId: string) => string | undefined;
  /**
   * Called after servers were added to the list, or a channel turned out
   * to belong to one of them
   */
  onChange?: () => void;
};

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Parse a stored channel -> server map. Unreadable entries are skipped.
 * @param raw Stored value
 */
export function parseProtectedServerChannels(
  raw: string | null,
): [channelId: string, serverId: string][] {
  if (raw === null) return [];

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [];
  }

  return Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => isId(entry[0]) && isId(entry[1]),
  );
}

function defaultStorage(): ProtectedPinStorage | undefined {
  try {
    const storage = (globalThis as { localStorage?: ProtectedPinStorage })
      .localStorage;
    return storage ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read the lists again when another tab wrote one, for as long as `pins` is
 * in use.
 */
function followOtherTabs(
  pins: ProtectedServerPins,
  events: Partial<StorageEvents>,
): void {
  if (
    typeof events.addEventListener !== "function" ||
    typeof events.removeEventListener !== "function"
  ) {
    return;
  }

  const target = events as StorageEvents;
  const ref = new WeakRef(pins);
  const listener: StorageListener = ({ key }) => {
    const live = ref.deref();
    if (!live) target.removeEventListener("storage", listener);
    // No key: the whole store changed at once
    else if (
      typeof key !== "string" ||
      key.startsWith(SERVERS_KEY_PREFIX) ||
      key.startsWith(CHANNELS_KEY_PREFIX)
    ) {
      live.loadDevice();
    }
  };
  target.addEventListener("storage", listener);
}

/**
 * Whether the page runs in a shell with a native encryption store: the
 * desktop apps and the phone apps. A browser and a bot have none.
 */
export function shellHasNativeStore(): boolean {
  try {
    const page = globalThis as {
      __TAURI__?: { core?: { invoke?: unknown } };
      slogaShell?: { e2ee?: unknown };
      Capacitor?: {
        isNativePlatform?: () => boolean;
        isPluginAvailable?: (name: string) => boolean;
      };
    };

    if (page.__TAURI__?.core?.invoke) return true;
    if (page.slogaShell?.e2ee) return true;
    return (
      page.Capacitor?.isNativePlatform?.() === true &&
      page.Capacitor.isPluginAvailable?.("E2ee") === true
    );
  } catch {
    // A shell that can't be asked counts as one that has a store
    return true;
  }
}

/**
 * One-way list of Protected servers (see module comment).
 */
export class ProtectedServerPins {
  /** Every listed server, whichever account stored it, and native's. */
  readonly #ids = new ReactiveSet<string>();
  /** The servers stored under the loaded user, plus pre-load adds. */
  readonly #own = new Set<string>();
  /**
   * Channel -> server, for every channel object seen this session and every
   * stored one.
   */
  readonly #servers = new ReactiveMap<string, string>();
  /** The channels written under the loaded user's key. */
  readonly #ownChannels = new Set<string>();

  readonly #storage: () => ProtectedPinStorage | undefined;
  readonly #heldServerOf: ((channelId: string) => string | undefined) | null;
  readonly #onChange: (() => void) | undefined;
  readonly #gate: Accessor<ProtectedServerGate>;
  readonly #setGate: Setter<ProtectedServerGate>;
  readonly #storeFailed: Accessor<boolean>;
  readonly #setStoreFailed: Setter<boolean>;
  #userId: string | undefined;

  /**
   * @param options See {@link ProtectedServerPinsOptions}
   */
  constructor(options: ProtectedServerPinsOptions = {}) {
    const { storage, events, native, heldServerOf, onChange } = options;
    this.#storage = storage ? () => storage : defaultStorage;
    this.#heldServerOf = heldServerOf ?? null;

    [this.#gate, this.#setGate] = createSignal<ProtectedServerGate>(
      (native ?? shellHasNativeStore()) ? "checking" : "open",
    );
    [this.#storeFailed, this.#setStoreFailed] = createSignal(false);

    // Read once here, untracked: Ready reads again. The listener comes
    // after, since its owner is still being built
    untrack(() => this.loadDevice());
    this.#onChange = onChange;
    followOtherTabs(this, events ?? (globalThis as Partial<StorageEvents>));
  }

  /**
   * Whether a server is listed on this device, under any account or by the
   * native store (reactive).
   * @param serverId Server id
   */
  has(serverId: string): boolean {
    return this.#ids.has(serverId);
  }

  /** Whether any server is listed on this device (reactive). */
  get any(): boolean {
    return this.#ids.size > 0;
  }

  /**
   * Every server stored under the loaded user (and those added before the
   * first load). `has` still answers true for the ones only another account
   * stored.
   */
  all(): string[] {
    return [...this.#own];
  }

  /**
   * Whether the last write didn't persist: no storage, a storage that
   * refuses, or no user to write under yet (reactive). The list still holds
   * for this session.
   */
  get storeFailed(): boolean {
    return this.#storeFailed();
  }

  /**
   * `"checking"` until the native list was read once, then `"open"`
   * (reactive). Always `"open"` where there can be no native list.
   */
  get gate(): ProtectedServerGate {
    return this.#gate();
  }

  /**
   * The server a channel belongs to, as far as this device remembers
   * (reactive). Once that is a listed server it never changes.
   * @param channelId Channel id
   */
  serverOf(channelId: string): string | undefined {
    return this.#servers.get(channelId);
  }

  /**
   * List a server (one-way) and store it for the loaded user. A repeated
   * call writes again when the store lost it.
   * @param serverId Server id
   */
  add(serverId: string): void {
    if (!isId(serverId)) return;
    const fresh = untrack(() => this.#adopt([serverId], []));
    this.#own.add(serverId);
    this.#persist();
    if (fresh) this.#onChange?.();
  }

  /**
   * Remember which server a channel belongs to. Taken only from a channel
   * object this client holds that names that same server, never from an
   * address: with no such object nothing changes. The first server stays,
   * except that a listed one replaces one that isn't.
   * @param channelId Channel id
   * @param serverId Server id
   */
  bindChannel(channelId: string, serverId: string): void {
    if (!isId(channelId) || !isId(serverId)) return;

    untrack(() => {
      if (
        this.#heldServerOf !== null &&
        this.#heldServerOf(channelId) !== serverId
      ) {
        return;
      }

      const known = this.#servers.get(channelId) === serverId;
      this.#remember(channelId, serverId);
      if (this.#servers.get(channelId) !== serverId) return;
      if (!this.#ids.has(serverId)) return;

      if (!this.#ownChannels.has(channelId)) {
        this.#ownChannels.add(channelId);
        this.#persist();
      }
      if (!known) this.#onChange?.();
    });
  }

  /**
   * Take the native store's answer: its servers and channels are merged,
   * and plain writes stop waiting. Anything that is not an answer is
   * ignored, and they keep waiting.
   * @param answer The lists, or `"unavailable"`
   */
  setNative(answer: NativeServerPins): void {
    if (answer === "unavailable") {
      this.#setGate("open");
      return;
    }

    if (
      typeof answer !== "object" ||
      answer === null ||
      !Array.isArray(answer.serverIds) ||
      !Array.isArray(answer.channels)
    ) {
      return;
    }

    const servers = answer.serverIds.filter(isId);
    const channels = answer.channels.filter(
      (entry) => Array.isArray(entry) && isId(entry[0]) && isId(entry[1]),
    );

    batch(() => {
      const fresh = untrack(() => this.#adopt(servers, channels));
      for (const id of servers) this.#own.add(id);
      for (const [id, server] of channels) {
        if (this.#ids.has(server)) this.#ownChannels.add(id);
      }

      if (servers.length || channels.length) this.#persist();
      // Before the gate opens, so no reader sees it open without the list
      if (fresh) this.#onChange?.();
      this.#setGate("open");
    });
  }

  /** Make plain writes wait until the next `setNative`. */
  setChecking(): void {
    this.#setGate("checking");
  }

  /**
   * Read every account's stored lists on this device. Runs when the list is
   * built and when another tab wrote a list; call it again at the top of
   * Ready, whether or not the user id is known. Nothing is written and nothing held is dropped.
   */
  loadDevice(): void {
    const storage = this.#storage();
    if (!storage) return;
    if (untrack(() => this.#readDevice(storage))) this.#onChange?.();
  }

  /**
   * Load the lists of a user, after every other account's. Servers added
   * before the first load are kept and written for this user. Another user
   * than before changes what `all` lists and where later writes go, and
   * nothing else.
   * @param userId User id
   */
  loadFor(userId: string): void {
    if (!isId(userId)) return;
    if (this.#userId !== undefined && this.#userId !== userId) {
      this.#own.clear();
      this.#ownChannels.clear();
    }
    this.#userId = userId;

    const storage = this.#storage();
    if (!storage) {
      if (this.#own.size > 0) this.#setStoreFailed(true);
      return;
    }

    let changed = untrack(() => this.#readDevice(storage));
    const pending = this.#own.size > 0 || this.#ownChannels.size > 0;

    try {
      const ids = parseProtectedPins(
        storage.getItem(protectedServerPinsKey(userId)),
      ).ids;
      const channels = parseProtectedServerChannels(
        storage.getItem(protectedServerChannelsKey(userId)),
      );
      // A store that can't list its keys is read here only
      changed = untrack(() => this.#adopt(ids, channels)) || changed;
      for (const id of ids) this.#own.add(id);
      for (const [channel, server] of channels) {
        this.#own.add(server);
        this.#ownChannels.add(channel);
      }
      if (pending) this.#persist();
      else this.#setStoreFailed(false);
    } catch {
      this.#setStoreFailed(true);
    }

    if (changed) this.#onChange?.();
  }

  /**
   * Remember a channel's server. A listed server is never replaced, and
   * replaces one that isn't listed.
   */
  #remember(channelId: string, serverId: string): void {
    const held = this.#servers.get(channelId);
    if (held === serverId) return;
    if (held !== undefined) {
      if (this.#ids.has(held) || !this.#ids.has(serverId)) return;
    }
    this.#servers.set(channelId, serverId);
  }

  /**
   * Merge servers and channels into what `has` and `serverOf` answer from.
   * A stored or native channel entry is written for listed servers only, so
   * the server it names is listed too.
   * @returns Whether a server or a listed server's channel is new
   */
  #adopt(servers: string[], channels: [string, string][]): boolean {
    let fresh = false;

    batch(() => {
      for (const id of [...servers, ...channels.map(([, server]) => server)]) {
        if (this.#ids.has(id)) continue;
        this.#ids.add(id);
        fresh = true;
      }

      for (const [channel, server] of channels) {
        const before = this.#servers.get(channel);
        this.#remember(channel, server);
        if (before !== this.#servers.get(channel)) fresh = true;
      }
    });

    return fresh;
  }

  #readDevice(storage: ProtectedPinStorage): boolean {
    const servers: string[] = [];
    const channels: [string, string][] = [];
    const keys: string[] = [];

    try {
      const count = storage.length;
      if (typeof count !== "number" || typeof storage.key !== "function") {
        return false;
      }
      for (let index = 0; index < count; index++) {
        const key = storage.key(index);
        if (typeof key === "string") keys.push(key);
      }
    } catch {
      // Keys read so far are still used
    }

    for (const key of keys) {
      try {
        if (key.startsWith(SERVERS_KEY_PREFIX)) {
          servers.push(...parseProtectedPins(storage.getItem(key)).ids);
        } else if (key.startsWith(CHANNELS_KEY_PREFIX)) {
          channels.push(...parseProtectedServerChannels(storage.getItem(key)));
        }
      } catch {
        // Unreadable list: the others still count
      }
    }

    return this.#adopt(servers, channels);
  }

  /**
   * Write the loaded user's lists, over what the store holds for that user
   * now (another tab may have added to them). What only another account
   * stored is not copied over. Each write is read back.
   */
  #persist(): void {
    const userId = this.#userId;
    const storage = this.#storage();
    if (userId === undefined || !storage) {
      this.#setStoreFailed(true);
      return;
    }

    let fresh = false;
    try {
      untrack(() => {
        // A channel seen before its server was listed is stored now
        for (const [channel, server] of this.#servers) {
          if (this.#own.has(server)) this.#ownChannels.add(channel);
        }

        const serversKey = protectedServerPinsKey(userId);
        const storedServers = parseProtectedPins(
          storage.getItem(serversKey),
        ).ids;
        const channelsKey = protectedServerChannelsKey(userId);
        const storedChannels = parseProtectedServerChannels(
          storage.getItem(channelsKey),
        );
        fresh = this.#adopt(storedServers, storedChannels);
        for (const id of storedServers) this.#own.add(id);
        for (const [channel] of storedChannels) this.#ownChannels.add(channel);

        write(storage, serversKey, JSON.stringify([...this.#own]));

        const channels: Record<string, string> = {};
        for (const channel of this.#ownChannels) {
          const server = this.#servers.get(channel);
          if (server !== undefined) channels[channel] = server;
        }
        if (Object.keys(channels).length) {
          write(storage, channelsKey, JSON.stringify(channels));
        }
      });
      this.#setStoreFailed(false);
    } catch {
      // Refused: the list still holds in memory
      this.#setStoreFailed(true);
    }

    if (fresh) this.#onChange?.();
  }
}

/** Write a value unless it is there already, and check that it landed. */
function write(storage: ProtectedPinStorage, key: string, value: string): void {
  if (storage.getItem(key) === value) return;
  storage.setItem(key, value);
  if (storage.getItem(key) !== value) throw new Error("not stored");
}
