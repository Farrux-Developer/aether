import { signCall, verifyCall, type Context } from "@/lib/rtc/protocol";
import { decodeProtectedHeader } from "jose";
import { playVoice } from "./voice-data";
import { CompactEncrypt, compactDecrypt, base64url, importJWK } from "jose";
import { z } from "zod";
import {
  generateDevice,
  checkPublic,
  proof,
  comparison,
  reader,
  encryptText,
  decryptText,
  type PublicDevice,
  type Reader,
  type SecretDevice,
} from "@/lib/chat/envelope";
import type { Device, Outgoing } from "@/lib/chat/offline";
import { GLOBAL, type Message } from "@/lib/chat/types";
import { request, RequestError } from "./client";

interface Trust {
  accepted: string[];
  code: string;
  verified: boolean;
  peer: string;
}
export interface KeyStatus {
  room: string;
  code: string;
  changed: boolean;
  verified: boolean;
  count: number;
  ids: string[];
  accepted: string[];
}
const changed =
  "Изменились ключи устройств. Сверьте код безопасности и повторите отправку.";
const archive = z.strictObject({
  owner: z.uuid(),
  readers: z.array(reader).min(1).max(64),
});
export class Security {
  private publication?: Promise<void>;
  private constructor(
    private store: Device,
    private device: SecretDevice,
    private readers: Reader[],
  ) {}
  static async open(store: Device) {
    const key =
      (await store.secret<SecretDevice>("device")) ??
      (await store.createSecret("device", await generateDevice(store.user.id)));
    const history = (await store.secret<Reader[]>("readers")) ?? [];
    return new Security(store, key, [
      { id: key.public.id, box: key.box },
      ...history,
    ]);
  }
  get id() {
    return this.device.public.id;
  }
  publish() {
    return (this.publication ??= this.register().catch((e) => {
      this.publication = undefined;
      throw e;
    }));
  }
  private async register() {
    const sid = this.store.user.sessionId;
    await request(
      "chat/keys",
      {
        action: "register",
        key: this.device.public,
        proof: await proof(this.device, sid),
      },
      sid,
    );
  }
  async status(
    room: string,
    peer: string,
    devices: PublicDevice[],
  ): Promise<KeyStatus> {
    const keys = await Promise.all(devices.map(checkPublic));
    if (
      keys.some((k) => k.owner !== peer && k.owner !== this.store.user.id) ||
      new Set(keys.map((k) => k.id)).size !== keys.length
    )
      throw Error("Invalid key directory");
    const ids = keys.map((k) => k.id);
    const available =
      ids.includes(this.id) && keys.some((k) => k.owner === peer);
    const code = available ? await comparison(room, keys) : "";
    let trust = await this.store.secret<Trust>("trust:" + room);
    if (!trust && code)
      trust = await this.store.createSecret("trust:" + room, {
        code,
        accepted: ids,
        verified: false,
        peer,
      });
    const status = {
      room,
      code,
      ids,
      accepted: trust?.peer === peer ? trust.accepted : [],
      changed:
        !!trust && !!code && (trust.code !== code || trust.peer !== peer),
      verified: !!trust?.verified && trust.code === code && trust.peer === peer,
      count: keys.length,
    };
    await this.store.saveSecret("status:" + room, status);
    return status;
  }
  cached(room: string) {
    return this.store.secret<KeyStatus>("status:" + room);
  }
  async lookup(room: string) {
    await this.publish();
    const { keys, peer } = await request<{
      keys: PublicDevice[];
      peer: string;
    }>("chat/keys", { action: "lookup", room }, this.store.user.sessionId);
    return { keys, peer, status: await this.status(room, peer, keys) };
  }
  async confirm(expected: KeyStatus) {
    const { peer, status } = await this.lookup(expected.room);
    if (!status.code || status.code !== expected.code)
      throw new RequestError(409, changed);
    await this.store.saveSecret("trust:" + expected.room, {
      code: expected.code,
      verified: true,
      accepted: [...new Set([...status.accepted, ...status.ids])],
      peer,
    });
  }
  async callIdentity(room: string) {
    const { status, peer, keys } = await this.lookup(room);
    if (!status.code || status.changed) throw new RequestError(409, changed);
    const owner = this.store.user.id;
    return {
      verified: status.verified,
      sign: (
        ref: Omit<Context, "sender" | "recipient" | "room">,
        sdp: string,
      ) =>
        signCall(
          this.device,
          { ...ref, sender: owner, recipient: peer, room },
          sdp,
        ),
      verify: async (
        ref: Omit<Context, "sender" | "recipient" | "room">,
        token: string,
      ) => {
        const { kid } = decodeProtectedHeader(token);
        const key = keys.find((k) => k.id === kid && k.owner === peer);
        if (!key) throw Error("Unknown device");
        return verifyCall(
          key,
          { ...ref, sender: peer, recipient: owner, room },
          token,
        );
      },
    };
  }
  async packet(item: Outgoing) {
    if (item.packet) return item.packet;
    const { keys, status } = await this.lookup(item.room);
    if (!status.code)
      throw new RequestError(
        409,
        "У собеседника нет активного ключа. Повторите после его входа.",
      );
    if (status.changed) throw new RequestError(409, changed);
    const packet = await encryptText(
      this.device,
      keys,
      {
        room: item.room,
        clientId: item.id,
        sender: this.store.user.id,
        voice: item.voice?.digest,
      },
      item.voice?.manifest ?? item.body,
    );
    // Store the exact JWS before sending. JOSE generates new randomness per encryption.
    await this.store.update(item.id, { ...item, packet }, false);
    return packet;
  }
  voice(room: string, m: Message, text: string) {
    return playVoice(this.store, room, m, text);
  }
  async read(room: string, m: Message) {
    if (!m.author || m.version !== 2 || room === GLOBAL)
      throw Error("Missing public key");
    return decryptText(
      m.body,
      m.author,
      {
        room,
        clientId: m.clientId,
        sender: m.sender,
        voice: m.voice ?? undefined,
      },
      this.readers,
    );
  }
  // Backups carry decryption keys only. Restoring one cannot impersonate
  // the old device or authorize it to receive future messages.
  async backup() {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const data = new TextEncoder().encode(
      JSON.stringify({ owner: this.store.user.id, readers: this.readers }),
    );
    const file = await new CompactEncrypt(data)
      .setProtectedHeader({
        alg: "dir",
        enc: "A256GCM",
        typ: "aether-backup-v1",
      })
      .encrypt(key);
    return { file, code: base64url.encode(key) };
  }
  async restore(file: string, code: string) {
    const { plaintext, protectedHeader } = await compactDecrypt(
      file.trim(),
      base64url.decode(code.trim()),
      {
        keyManagementAlgorithms: ["dir"],
        contentEncryptionAlgorithms: ["A256GCM"],
      },
    );
    const saved = archive.parse(
      JSON.parse(new TextDecoder().decode(plaintext)),
    );
    if (
      protectedHeader.typ !== "aether-backup-v1" ||
      saved.owner !== this.store.user.id
    )
      throw Error("Wrong backup");
    const all = new Map(this.readers.map((k) => [k.id, k]));
    for (const key of saved.readers) {
      await importJWK(key.box, "ECDH-ES+A256KW");
      if (!all.has(key.id)) all.set(key.id, key);
    }
    if (all.size > 64) throw Error("Backup too large");
    const readers = [...all.values()];
    await this.store.saveSecret("readers", readers.slice(1));
    this.readers = readers;
  }
}
