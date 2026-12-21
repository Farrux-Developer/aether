import { openDB, type DBSchema } from "idb";
import type { Session, Message, Room } from "./types";

export type History = { room: string; messages: Message[]; older: boolean };
export type Draft = { id: string; body: string };
export type Outgoing = Draft & {
  room: string;
  time: string;
  error?: string;
  packet?: string;
  voice?: { digest: string; bytes: number; manifest: string };
};
type Sealed = {
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
  revision?: string;
};
type Identity = {
  push?: { id: string; expires: number; seen: string[] };
  id: string;
  key: CryptoKey;
  profile: Sealed;
};
interface Database extends DBSchema {
  meta: { key: string; value: Identity };
  data: { key: string; value: Sealed };
  logout: { key: string; value: string };
}
function connect() {
  return openDB<Database>("aether-device", 1, {
    upgrade(db) {
      db.createObjectStore("meta");
      db.createObjectStore("data");
      db.createObjectStore("logout");
    },
  });
}
let dbPromise: ReturnType<typeof connect> | undefined;
const database = () => (dbPromise ??= connect());
const utf8 = new TextEncoder();
function parameters(iv: Sealed["iv"], name: string) {
  return { name: "AES-GCM", iv, additionalData: utf8.encode(name) };
}
async function seal(
  key: CryptoKey,
  name: string,
  value: unknown,
): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    parameters(iv, name),
    key,
    utf8.encode(JSON.stringify(value)),
  );
  return { iv, data };
}
async function unseal<T>(
  key: CryptoKey,
  name: string,
  box: Sealed,
): Promise<T> {
  const bytes = await crypto.subtle.decrypt(
    parameters(box.iv, name),
    key,
    box.data,
  );
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function announce(kind: "session" | "outbox", session: string) {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel("aether-device");
  channel.postMessage({ kind, session });
  channel.close();
}

export async function forget(session?: string, defer = false) {
  const db = await database();
  const tx = db.transaction(["meta", "data", "logout"], "readwrite");
  const current = await tx.objectStore("meta").get("active");
  if (!session || current?.id === session) {
    await tx.objectStore("data").clear();
    await tx.objectStore("meta").clear();
    if (defer && session)
      await tx.objectStore("logout").put(session, "pending");
  }
  await tx.done;
  if (current && (!session || session === current.id)) announce("session", "");
}
export async function pendingLogout() {
  return (await database()).get("logout", "pending");
}
export async function finishLogout(id: string) {
  const tx = (await database()).transaction("logout", "readwrite");
  if ((await tx.store.get("pending")) === id) await tx.store.delete("pending");
  await tx.done;
}

export async function restore() {
  const active = await (await database()).get("meta", "active");
  if (!active) return;
  const user = await unseal<Session>(active.key, "profile", active.profile);
  if (
    user.sessionId !== active.id ||
    !(Date.parse(user.expiresAt) > Date.now())
  ) {
    await forget(active.id);
    return;
  }
  return new Device(user, active.key);
}

export async function remember(user: Session) {
  const db = await database();
  const existing = await db.get("meta", "active");
  if (existing?.id === user.sessionId) return new Device(user, existing.key);
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const profile = await seal(key, "profile", user);
  const tx = db.transaction(["meta", "data", "logout"], "readwrite");
  const current = await tx.objectStore("meta").get("active");
  if (current?.id === user.sessionId) return new Device(user, current.key);
  await tx.objectStore("data").clear();
  await tx.objectStore("logout").clear();
  await tx
    .objectStore("meta")
    .put({ id: user.sessionId, key, profile }, "active");
  await tx.done;
  announce("session", user.sessionId);
  return new Device(user, key);
}

export class Device {
  private tail = Promise.resolve();
  constructor(
    readonly user: Session,
    private key: CryptoKey,
  ) {}

  // Encrypt before beginning an IDB transaction. A stale tab cannot recreate
  // another session's records after logout or an account change.
  private serial<T>(fn: () => Promise<T>) {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private async transaction() {
    const tx = (await database()).transaction(["meta", "data"], "readwrite");
    const active = await tx.objectStore("meta").get("active");
    if (active?.id !== this.user.sessionId) throw Error("Session changed");
    return tx;
  }
  // The worker may match and deduplicate push IDs without opening the encrypted vault.
  async bindPush(id: string | null) {
    const tx = await this.transaction();
    const meta = tx.objectStore("meta");
    const active = await meta.get("active");
    if (!active || active.id !== this.user.sessionId)
      throw Error("Session changed");
    if (id) {
      if (active.push?.id !== id)
        active.push = {
          id,
          expires: Date.parse(this.user.expiresAt),
          seen: [],
        };
    } else delete active.push;
    await meta.put(active, "active");
    await tx.done;
  }
  private async read<T>(name: string) {
    const box = await (await database()).get("data", name);
    if (box) return unseal<T>(this.key, name, box);
  }
  private async records<T>(prefix: string) {
    const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
    const tx = (await database()).transaction("data");
    const [keys, values] = await Promise.all([
      tx.store.getAllKeys(range),
      tx.store.getAll(range),
    ]);
    return Promise.all(
      values.map(
        async (box, i) =>
          [
            keys[i].slice(prefix.length),
            await unseal<T>(this.key, keys[i], box),
          ] as const,
      ),
    );
  }
  private save(name: string, value: unknown, revision?: string) {
    return this.serial(async () => {
      const box = await seal(this.key, name, value);
      const tx = await this.transaction();
      await tx.objectStore("data").put({ ...box, revision }, name);
      await tx.done;
    });
  }
  // Keep protocol material inside the same encrypted, session-scoped vault.
  secret<T>(name: string) {
    return this.read<T>("e2ee:" + name);
  }
  saveSecret(name: string, value: unknown) {
    return this.save("e2ee:" + name, value);
  }
  async createSecret<T>(label: string, initial: T) {
    const name = "e2ee:" + label;
    const box = await seal(this.key, name, initial);
    const tx = await this.transaction();
    const store = tx.objectStore("data");
    const existing = await store.get(name);
    if (!existing) await store.add(box, name);
    await tx.done;
    return existing ? unseal<T>(this.key, name, existing) : initial;
  }
  async initial() {
    const [rooms, selected, drafts] = await Promise.all([
      this.read<Room[]>("rooms"),
      this.read<string>("selected"),
      this.records<Draft>("draft:"),
    ]);
    return { rooms: rooms ?? [], selected, drafts: Object.fromEntries(drafts) };
  }
  select(room: string) {
    return this.save("selected", room);
  }
  draft(room: string, draft: Draft) {
    return this.save("draft:" + room, draft, draft.id);
  }
  rooms(rooms: Room[]) {
    return this.save("rooms", rooms);
  }
  history(room: string) {
    return this.read<History>("history:" + room);
  }
  cache(history: History) {
    return this.save("history:" + history.room, {
      ...history,
      messages: history.messages.slice(-300),
      older: history.older || history.messages.length > 300,
    });
  }
  async pending() {
    return (await this.records<Outgoing>("send:"))
      .map(([, v]) => v)
      .sort((a, b) => a.time.localeCompare(b.time));
  }
  async cachedVoice(digest: string) {
    const keys = await (
      await database()
    ).getAllKeys("data", IDBKeyRange.bound("played:", "played:~"));
    const match = keys.find((k) => k.endsWith(":" + digest));
    return match ? this.read<string>(match) : undefined;
  }
  cacheVoice(digest: string, encrypted: string) {
    return this.serial(async () => {
      const name = "played:" + Date.now() + ":" + digest;
      const box = await seal(this.key, name, encrypted);
      const tx = await this.transaction();
      const data = tx.objectStore("data");
      const keys = await data.getAllKeys(
        IDBKeyRange.bound("played:", "played:~"),
      );
      if (!keys.some((k) => k.endsWith(":" + digest))) {
        for (const old of keys.slice(0, Math.max(0, keys.length - 7)))
          await data.delete(old);
        await data.put(box, name);
      }
      await tx.done;
    });
  }
  clip(id: string) {
    return this.read<string>("clip:" + id);
  }
  enqueue(item: Outgoing, audio?: string) {
    return this.serial(async () => {
      const name = "send:" + item.id;
      const draft = "draft:" + item.room;
      if (!!audio !== !!item.voice) throw Error("Missing voice data");
      const clip = audio
        ? await seal(this.key, "clip:" + item.id, audio)
        : null;
      const box = await seal(this.key, name, item);
      const tx = await this.transaction();
      const store = tx.objectStore("data");
      await store.put(box, name);
      if (clip) await store.put(clip, "clip:" + item.id);
      if ((await store.get(draft))?.revision === item.id)
        await store.delete(draft);
      await tx.done;
      announce("outbox", this.user.sessionId);
    });
  }
  update(id: string, value?: Outgoing, broadcast = true) {
    return this.serial(async () => {
      const name = "send:" + id;
      const box = value ? await seal(this.key, name, value) : null;
      const tx = await this.transaction();
      const store = tx.objectStore("data");
      if (!box) {
        await store.delete(name);
        await store.delete("clip:" + id);
      } else if (await store.getKey(name)) await store.put(box, name);
      await tx.done;
      if (broadcast) announce("outbox", this.user.sessionId);
    });
  }
}
