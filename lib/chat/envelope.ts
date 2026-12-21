import {
  base64url,
  CompactSign,
  compactVerify,
  GeneralEncrypt,
  generalDecrypt,
  generateKeyPair,
  exportJWK,
  importJWK,
} from "jose";
import { z } from "zod";

const jweAlg = "ECDH-ES+A256KW",
  enc = "A256GCM",
  sigAlg = "ES256";
const utf8 = new TextEncoder();
const decode = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const bytes = (value: unknown) => utf8.encode(JSON.stringify(value));
const encoded = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const coord = encoded.length(43);
const point = z.strictObject({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: coord,
  y: coord,
});
const privatePoint = point.extend({ d: coord });
export const publicDevice = z.strictObject({
  id: coord,
  owner: z.uuid(),
  box: point,
  sign: point,
});
export type PublicDevice = z.infer<typeof publicDevice>;
export const reader = z.strictObject({ id: coord, box: privatePoint });
export type Reader = z.infer<typeof reader>;
export type SecretDevice = {
  public: PublicDevice;
  box: Reader["box"];
  sign: Reader["box"];
};
export type Context = {
  room: string;
  sender: string;
  clientId: string;
  voice?: string;
};
const envelope = z.strictObject({
  protected: encoded,
  ciphertext: encoded.max(11000),
  iv: encoded.length(16),
  tag: encoded.length(22),
  recipients: z
    .array(
      z.strictObject({
        header: z.strictObject({ kid: coord, epk: point }),
        encrypted_key: encoded.length(54),
      }),
    )
    .min(2)
    .max(32),
});
async function digest(value: unknown) {
  return base64url.encode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(value))),
  );
}
function fingerprint({ owner, box, sign }: Omit<PublicDevice, "id">) {
  return digest(["aether-key-v2", owner, box.x, box.y, sign.x, sign.y]);
}
export async function generateDevice(owner: string): Promise<SecretDevice> {
  const encryption = await generateKeyPair(jweAlg, {
    crv: "P-256",
    extractable: true,
  });
  const signature = await generateKeyPair(sigAlg, { extractable: true });
  const fields = {
    owner,
    box: point.parse(await exportJWK(encryption.publicKey)),
    sign: point.parse(await exportJWK(signature.publicKey)),
  };
  return {
    public: { ...fields, id: await fingerprint(fields) },
    box: privatePoint.parse(await exportJWK(encryption.privateKey)),
    sign: privatePoint.parse(await exportJWK(signature.privateKey)),
  };
}
export async function checkPublic(value: unknown) {
  const key = publicDevice.parse(value);
  if (key.id !== (await fingerprint(key)))
    throw Error("Key fingerprint mismatch");
  await Promise.all([importJWK(key.box, jweAlg), importJWK(key.sign, sigAlg)]);
  return key;
}
export async function proof(device: SecretDevice, session: string) {
  return new CompactSign(bytes([session, device.public.id]))
    .setProtectedHeader({ alg: sigAlg, typ: "aether-device" })
    .sign(await importJWK(device.sign, sigAlg));
}
export async function checkProof(
  key: PublicDevice,
  session: string,
  token: string,
) {
  await checkPublic(key);
  const { payload, protectedHeader } = await compactVerify(
    token,
    await importJWK(key.sign, sigAlg),
    { algorithms: [sigAlg] },
  );
  if (
    protectedHeader.typ !== "aether-device" ||
    decode(payload) !== JSON.stringify([session, key.id])
  )
    throw Error("Invalid proof");
}
export async function comparison(room: string, devices: PublicDevice[]) {
  const raw = await crypto.subtle.digest(
    "SHA-256",
    bytes(["aether-code-v2", room, devices.map((k) => k.id).sort()]),
  );
  return Array.from(new Uint8Array(raw), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()
    .match(/.{8}/g)!
    .join(" ");
}

export async function encryptText(
  device: SecretDevice,
  recipients: PublicDevice[],
  context: Context,
  text: string,
) {
  if (
    !text.trim() ||
    text.length > 2000 ||
    device.public.owner !== context.sender ||
    recipients.length < 2 ||
    recipients.length > 32
  )
    throw Error("Invalid message");
  const jwe = new GeneralEncrypt(utf8.encode(text.trim())).setProtectedHeader({
    alg: jweAlg,
    enc,
  });
  for (const recipient of recipients) {
    const key = await checkPublic(recipient);
    jwe
      .addRecipient(await importJWK(key.box, jweAlg))
      .setUnprotectedHeader({ kid: key.id });
  }
  const payload = await jwe.encrypt();
  return new CompactSign(bytes(payload))
    .setProtectedHeader({
      alg: sigAlg,
      typ: context.voice ? "aether-voice-v1" : "aether-dm-v2",
      voice: context.voice,
      kid: device.public.id,
      room: context.room,
      sender: context.sender,
      clientId: context.clientId,
    })
    .sign(await importJWK(device.sign, sigAlg));
}

// Verify the signature and bind the exact encrypted payload to one sender,
// conversation and idempotency key before any decryption or database write.
export async function verifyEnvelope(
  packet: string,
  author: PublicDevice,
  context: Context,
) {
  const key = await checkPublic(author);
  const { payload, protectedHeader: h } = await compactVerify(
    packet,
    await importJWK(key.sign, sigAlg),
    { algorithms: [sigAlg] },
  );
  if (
    h.typ !== (context.voice ? "aether-voice-v1" : "aether-dm-v2") ||
    h.voice !== context.voice ||
    h.kid !== key.id ||
    key.owner !== context.sender ||
    h.room !== context.room ||
    h.sender !== context.sender ||
    h.clientId !== context.clientId
  )
    throw Error("Invalid context");
  const box = envelope.parse(JSON.parse(decode(payload)));
  if (box.protected !== base64url.encode(bytes({ alg: jweAlg, enc })))
    throw Error("Unexpected encryption parameters");
  const ids = box.recipients.map((r) => r.header.kid);
  if (!ids.includes(key.id) || new Set(ids).size !== ids.length)
    throw Error("Invalid recipients");
  return box;
}
export async function decryptText(
  packet: string,
  author: PublicDevice,
  context: Context,
  readers: Reader[],
) {
  const box = await verifyEnvelope(packet, author, context);
  for (const key of readers) {
    const recipient = box.recipients.find((r) => r.header.kid === key.id);
    if (!recipient) continue;
    const { plaintext } = await generalDecrypt(
      { ...box, recipients: [recipient] },
      await importJWK(key.box, jweAlg),
      { keyManagementAlgorithms: [jweAlg], contentEncryptionAlgorithms: [enc] },
    );
    const text = decode(plaintext);
    if (!text.trim() || text.length > 2000) throw Error("Invalid text");
    return text;
  }
  return null;
}
