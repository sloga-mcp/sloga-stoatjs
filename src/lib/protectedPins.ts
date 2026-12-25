/**
 * Client-wide, one-way set of channel ids this device has seen protected
 * (plan D9a). A pin keeps a channel protected client-side even when the
 * server later omits or lowers the flag, so the send arm, the D25 strip and
 * the shield keep working. There is deliberately no `remove`.
 *
 * Persisted per user in `localStorage` under
 * `protected-channel-pins:<userId>`. Every storage access is guarded: an
 * unreadable or corrupt store leaves an in-memory set and `loadFailed`.
 *
 * Whether a channel is pinned is a fact about the channel on this device,
 * not about the signed-in account: `has` answers from every account's list
 * in the store, read when the set is built and again at Ready, and is never
 * emptied by a change of user. Writes stay per account, and `all` lists
 * the loaded account's pins only.
 *
 * S4 (design 9.4 "S4"): a pin also holds the channel's pre-protect history
 * `{ boundary, wiped }`, written by the E2EE bridge from native verified
 * state only. It lives under a SECOND key,
 * `protected-channel-history:<userId>`, as a JSON object keyed by channel
 * id; the id list and its format are untouched, so an older build still
 * reads its pins. The boundary is set once and `wiped` only goes to true.
 * Like the pins, the history is read from every account's store and kept
 * across a change of user, and written per account. Two stored boundaries
 * for one channel cannot both be right: that channel then reads as wiped
 * and takes no new history, and is stored as wiped for the loaded user.
 */
import { untrack } from "solid-js";

import { ReactiveMap } from "@solid-primitives/map";
import { ReactiveSet } from "@solid-primitives/set";

import { ulidTimeMs } from "./protectedHistory.js";

/**
 * The slice of the Web Storage API the pin set uses.
 */
export type ProtectedPinStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  /**
   * Number of stored keys. With `key`, lets the set read every account's
   * pins; a store without them is read for the loaded user only.
   */
  readonly length?: number;
  key?(index: number): string | null;
};

const PINS_KEY_PREFIX = "protected-channel-pins:";
const HISTORY_KEY_PREFIX = "protected-channel-history:";

/**
 * Storage key for a user's pins.
 * @param userId User id
 */
export function protectedPinsKey(userId: string): string {
  return `${PINS_KEY_PREFIX}${userId}`;
}

/**
 * Parse a stored pin list. Returns the valid ids and whether anything was
 * unreadable (not JSON, not an array, or a non-string entry).
 * @param raw Stored value
 */
export function parseProtectedPins(raw: string | null): {
  ids: string[];
  corrupt: boolean;
} {
  if (raw === null) return { ids: [], corrupt: false };

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ids: [], corrupt: true };
  }

  if (!Array.isArray(value)) return { ids: [], corrupt: true };

  const ids = value.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  return { ids, corrupt: ids.length !== value.length };
}

/**
 * A pinned channel's pre-protect history: the id of the last message
 * written before it was protected, and whether those messages were wiped.
 */
export type ProtectedPinHistory = { boundary: string; wiped: boolean };

/**
 * Storage key for the pre-protect history of a user's pins.
 * @param userId User id
 */
export function protectedHistoryKey(userId: string): string {
  return `${HISTORY_KEY_PREFIX}${userId}`;
}

function validPinHistory(value: unknown): value is ProtectedPinHistory {
  if (typeof value !== "object" || value === null) return false;
  const { boundary, wiped } = value as Record<string, unknown>;
  return (
    typeof boundary === "string" &&
    ulidTimeMs(boundary) !== null &&
    typeof wiped === "boolean"
  );
}

/**
 * Parse a stored history map. Returns the valid entries and whether
 * anything was unreadable (not JSON, not a plain object, or an entry that
 * is not `{ boundary: ULID, wiped: boolean }`).
 * @param raw Stored value
 */
export function parseProtectedHistory(raw: string | null): {
  entries: [string, ProtectedPinHistory][];
  corrupt: boolean;
} {
  if (raw === null) return { entries: [], corrupt: false };

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { entries: [], corrupt: true };
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { entries: [], corrupt: true };
  }

  const all = Object.entries(value as Record<string, unknown>);
  const entries: [string, ProtectedPinHistory][] = [];
  for (const [id, history] of all) {
    if (id.length && validPinHistory(history)) {
      entries.push([id, { boundary: history.boundary, wiped: history.wiped }]);
    }
  }
  return { entries, corrupt: entries.length !== all.length };
}

type HeldHistory = ProtectedPinHistory & { split?: true };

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
 * One-way pin set (see module comment).
 */
export class ProtectedPinSet {
  /** Every pin this device holds, whichever account stored it. */
  readonly #ids = new ReactiveSet<string>();
  /** The pins stored under the loaded user's key, plus pre-load adds. */
  readonly #own = new Set<string>();
  /**
   * The history this device holds for a pinned channel, whichever account
   * stored it. `split` marks stored boundaries that disagree.
   */
  readonly #history = new ReactiveMap<string, HeldHistory>();
  /** The ids whose history is written under the loaded user's key. */
  readonly #ownHistory = new Set<string>();
  /** The ids marked `split`, and whether one still has to be stored. */
  readonly #splitIds = new Set<string>();
  #splitUnstored = false;
  readonly #storage: () => ProtectedPinStorage | undefined;
  #userId: string | undefined;
  #loadFailed = false;

  /**
   * @param storage Storage to persist into; defaults to `localStorage`,
   *   resolved lazily on each use
   */
  constructor(storage?: ProtectedPinStorage) {
    this.#storage = storage ? () => storage : defaultStorage;
    // Read once here, untracked: Ready reads again
    untrack(() => this.loadDevice());
  }

  /**
   * Whether the last `loadFor` could not read the loaded user's store
   * (unavailable, corrupt, or partly unreadable). The set then holds what
   * was readable plus what was added in memory. A key listing that fails,
   * or another account's unreadable list, is skipped and not reported here.
   */
  get loadFailed(): boolean {
    return this.#loadFailed;
  }

  /**
   * Whether a channel is pinned protected on this device, under any
   * account (reactive).
   * @param id Channel id
   */
  has(id: string): boolean {
    return this.#ids.has(id);
  }

  /**
   * Every channel id pinned under the loaded user (and pins added before
   * the first load). Pins only another account stored are left out; `has`
   * still answers true for them.
   */
  all(): string[] {
    return [...this.#own];
  }

  /**
   * Pin a channel (one-way) and persist the set for the loaded user.
   * @param id Channel id
   */
  add(id: string): void {
    if (typeof id !== "string" || !id.length) return;
    if (!this.#ids.has(id)) this.#ids.add(id);
    if (this.#own.has(id)) return;
    this.#own.add(id);
    this.#persist();
  }

  /**
   * The pre-protect history this device holds for a pin, if any, under any
   * account (reactive). Reads as wiped when stored boundaries disagree.
   * @param id Channel id
   */
  historyOf(id: string): ProtectedPinHistory | undefined {
    const held = this.#history.get(id);
    if (!held) return undefined;
    return {
      boundary: held.boundary,
      wiped: held.wiped || held.split === true,
    };
  }

  /**
   * Store a pinned channel's pre-protect history and persist it. Only the
   * E2EE bridge calls this, from native verified state. One-way: the
   * boundary is set once and `wiped` only goes from false to true.
   *
   * Returns false, changing nothing, when the id is not pinned, the value
   * is not `{ boundary: ULID, wiped: boolean }`, the boundary differs from
   * the one this device holds under any account, the stored boundaries
   * disagree, or it would lower a held `wiped`. The caller treats false as
   * a mismatch with what this device saw before.
   * @param id Channel id
   * @param history Boundary and wipe state
   */
  setHistory(id: string, history: ProtectedPinHistory): boolean {
    if (!validPinHistory(history)) return false;

    // Another tab may have pinned this channel or stored its history first
    this.#mergeStoredHistory();
    if (this.#splitUnstored) this.#persistHistory();
    if (!this.#ids.has(id)) return false;

    const held = this.#history.get(id);
    if (held) {
      if (held.split) return false;
      if (held.boundary !== history.boundary) return false;
      if (held.wiped && !history.wiped) return false;
    }

    const changed = !held || held.wiped !== history.wiped;
    if (!changed && this.#ownHistory.has(id)) return true;

    if (changed) {
      this.#history.set(id, {
        boundary: history.boundary,
        wiped: history.wiped,
      });
    }
    this.#ownHistory.add(id);
    this.#persistHistory();
    return true;
  }

  /**
   * Read every account's pins on this device into the set `has` answers
   * from, and the history stored with them. Runs when the set is built;
   * call it again at the top of Ready, before the channel loop, whether or
   * not the user id is known. Nothing is written and nothing held is
   * dropped: unreadable entries are skipped. A store that cannot list its
   * keys is left to `loadFor`.
   */
  loadDevice(): void {
    const storage = this.#storage();
    if (!storage) return;
    this.#readDevice(storage);
  }

  #readDevice(storage: ProtectedPinStorage): void {
    const pinKeys: string[] = [];
    const historyKeys: string[] = [];
    try {
      const count = storage.length;
      if (typeof count !== "number" || typeof storage.key !== "function") {
        return;
      }
      for (let index = 0; index < count; index++) {
        const key = storage.key(index);
        if (typeof key !== "string") continue;
        if (key.startsWith(PINS_KEY_PREFIX)) pinKeys.push(key);
        else if (key.startsWith(HISTORY_KEY_PREFIX)) historyKeys.push(key);
      }
    } catch {
      // Keys read so far are still used
    }

    for (const key of pinKeys) {
      try {
        for (const id of parseProtectedPins(storage.getItem(key)).ids) {
          if (!this.#ids.has(id)) this.#ids.add(id);
        }
      } catch {
        // Unreadable list: the others still count
      }
    }

    // After the pins: history is kept for pinned ids only
    for (const key of historyKeys) {
      try {
        this.#adoptHistory(
          parseProtectedHistory(storage.getItem(key)).entries,
          false,
        );
      } catch {
        // Unreadable history: the others still count
      }
    }
  }

  /**
   * Load the pins for a user, merging them into the set, after every other
   * account's pins on this device (`loadDevice`). Call at the top of Ready,
   * before the channel loop. Pins added before the first load are kept and
   * written to this user's store. Switching to a different user keeps every
   * pin for `has` and every history for `historyOf`; `all` and later
   * writes follow the new user.
   * @param userId User id
   */
  loadFor(userId: string): void {
    if (this.#userId !== undefined && this.#userId !== userId) {
      this.#own.clear();
      this.#ownHistory.clear();
    }
    this.#userId = userId;
    this.#loadFailed = false;

    const storage = this.#storage();
    if (!storage) {
      this.#loadFailed = true;
      return;
    }

    this.#readDevice(storage);

    let raw: string | null;
    try {
      raw = storage.getItem(protectedPinsKey(userId));
    } catch {
      this.#loadFailed = true;
      return;
    }

    const { ids, corrupt } = parseProtectedPins(raw);
    if (corrupt) this.#loadFailed = true;

    for (const id of ids) {
      if (!this.#ids.has(id)) this.#ids.add(id);
      this.#own.add(id);
    }

    // Write back pins added before this load, or rewrite a corrupt store
    if (corrupt || this.#own.size !== new Set(ids).size) {
      this.#persist();
    }

    // The history of the pins; a corrupt store loads as empty
    let rawHistory: string | null;
    try {
      rawHistory = storage.getItem(protectedHistoryKey(userId));
    } catch {
      this.#loadFailed = true;
      return;
    }

    const stored = parseProtectedHistory(rawHistory);
    if (stored.corrupt) this.#loadFailed = true;
    const before = this.#ownHistory.size;
    this.#adoptHistory(stored.entries, true);

    // Write back history set before this load, and any split found by it
    if (before > 0 || this.#splitUnstored) this.#persistHistory();
  }

  /**
   * Take stored history entries this set does not hold yet, for pinned ids
   * only; for an id it holds with the same boundary, a stored `wiped`
   * raises it. A held boundary is never replaced: a stored one that
   * differs marks the id `split`. `own` says the entries come from the
   * loaded user's key.
   */
  #adoptHistory(entries: [string, ProtectedPinHistory][], own: boolean): void {
    for (const [id, history] of entries) {
      if (!this.#ids.has(id)) continue;
      if (own) this.#ownHistory.add(id);

      const held = this.#history.get(id);
      if (!held) {
        this.#history.set(id, {
          boundary: history.boundary,
          wiped: history.wiped,
        });
      } else if (held.boundary !== history.boundary) {
        if (!held.split) {
          this.#history.set(id, { ...held, split: true });
          this.#splitIds.add(id);
          this.#splitUnstored = true;
        }
      } else if (history.wiped && !held.wiped) {
        this.#history.set(id, { ...held, wiped: true });
      }
    }
  }

  /**
   * Merge what the store holds now into the history map, under every
   * account (another tab may have written it).
   */
  #mergeStoredHistory(): void {
    const storage = this.#storage();
    if (!storage) return;

    this.#readDevice(storage);
    if (this.#userId === undefined) return;

    try {
      this.#adoptHistory(
        parseProtectedHistory(
          storage.getItem(protectedHistoryKey(this.#userId)),
        ).entries,
        true,
      );
    } catch {
      // Unreadable store: the in-memory map decides
    }
  }

  /**
   * Write the loaded user's history, over the readable entries the store
   * holds for other ids, under the loaded user's second key. History only
   * another account stored is not copied over. A `split` id is written as
   * wiped, under the boundary this user's store has for it, or the held
   * one. The id list key is not touched.
   */
  #persistHistory(): void {
    if (this.#userId === undefined) return;
    const storage = this.#storage();
    if (!storage) return;

    const key = protectedHistoryKey(this.#userId);
    try {
      const stored = parseProtectedHistory(storage.getItem(key)).entries;
      const boundaries = new Map(
        stored.map(([id, history]) => [id, history.boundary]),
      );
      const own: [string, ProtectedPinHistory][] = [];
      for (const id of new Set([...this.#ownHistory, ...this.#splitIds])) {
        const held = this.#history.get(id);
        if (!held) continue;
        own.push(
          held.split
            ? [
                id,
                { boundary: boundaries.get(id) ?? held.boundary, wiped: true },
              ]
            : [id, { boundary: held.boundary, wiped: held.wiped }],
        );
      }
      storage.setItem(
        key,
        JSON.stringify(Object.fromEntries([...stored, ...own])),
      );
      this.#splitUnstored = false;
    } catch {
      // Quota or access failure: the in-memory map still holds it
    }
  }

  /**
   * Write the loaded user's pins, unioned with whatever the store holds
   * for that user now (another tab may have added pins), under the loaded
   * user's key. Pins only another account stored are not copied over.
   */
  #persist(): void {
    if (this.#userId === undefined) return;
    const storage = this.#storage();
    if (!storage) return;

    const key = protectedPinsKey(this.#userId);
    try {
      const stored = parseProtectedPins(storage.getItem(key)).ids;
      for (const id of stored) {
        if (!this.#ids.has(id)) this.#ids.add(id);
        this.#own.add(id);
      }
      storage.setItem(key, JSON.stringify([...this.#own]));
    } catch {
      // Quota or access failure: the in-memory set still holds the pin
    }
  }
}
