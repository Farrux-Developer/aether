import { base64url } from "jose";
import { z } from "zod";
import type { Device, Outgoing } from "@/lib/chat/offline";
import type { Message } from "@/lib/chat/types";
import { request, RequestError } from "./client";

export const secondsLimit = 60;
const sampleRate = 16000;
const minSamples = sampleRate / 4;
const maxSamples = secondsLimit * sampleRate;
const manifest = z.strictObject({
  format: z.literal("pcm16le-mono-16000"),
  key: z.string().regex(/^[\w-]{43}$/),
  iv: z.string().regex(/^[\w-]{16}$/),
  samples: z.number().int().min(minSamples).max(maxSamples),
});
export function duration(text: string) {
  try {
    return manifest.parse(JSON.parse(text)).samples / sampleRate;
  } catch {
    return 0;
  }
}
export function timecode(seconds: number) {
  const n = Math.ceil(seconds);
  return Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");
}

// Decode only the local recorder's output. Normalize to a bounded, single-channel
// PCM stream before encryption, independent of the browser's recording codec.
export async function normalize(recording: Blob) {
  if (!recording.size || recording.size > 8 * 1024 * 1024)
    throw Error("Recording size");
  const ctx = new OfflineAudioContext(1, 1, sampleRate);
  const decoded = await ctx.decodeAudioData(await recording.arrayBuffer());
  const count = Math.min(decoded.length, maxSamples);
  if (count < minSamples) throw Error("Too short");
  const pcm = new ArrayBuffer(count * 2);
  const view = new DataView(pcm);
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) =>
    decoded.getChannelData(i),
  );
  for (let i = 0; i < count; i++) {
    let value = 0;
    for (const channel of channels) value += channel[i];
    view.setInt16(
      i * 2,
      Math.round(Math.max(-1, Math.min(1, value / channels.length)) * 32767),
      true,
    );
  }
  return pcm;
}
// Construct the playback container locally. Remote bytes cannot supply headers.
export function wav(pcm: ArrayBuffer) {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const label = (pos: number, value: string) =>
    new Uint8Array(header, pos, value.length).set(
      new TextEncoder().encode(value),
    );
  label(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  return new Blob([header, pcm], { type: "audio/wav" });
}

const binding = (room: string, sender: string, id: string) =>
  new TextEncoder().encode(
    JSON.stringify(["aether-voice-v1", room, sender, id]),
  );
const digest = async (bytes: ArrayBuffer) =>
  base64url.encode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  );
export async function queueVoice(
  store: Device,
  room: string,
  pcm: ArrayBuffer,
) {
  const id = crypto.randomUUID();
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: binding(room, store.user.id, id) },
    key,
    pcm,
  );
  const metadata = manifest.parse({
    format: "pcm16le-mono-16000",
    samples: pcm.byteLength / 2,
    key: base64url.encode(
      new Uint8Array(await crypto.subtle.exportKey("raw", key)),
    ),
    iv: base64url.encode(iv),
  });
  const voice = {
    digest: await digest(encrypted),
    bytes: encrypted.byteLength,
    manifest: JSON.stringify(metadata),
  };
  await store.enqueue(
    {
      id,
      room,
      voice,
      time: new Date().toISOString(),
      body: "Голосовое сообщение · " + timecode(metadata.samples / sampleRate),
    },
    base64url.encode(new Uint8Array(encrypted)),
  );
}

type Ticket =
  | { kind: "database" | "ready" }
  | { kind: "s3"; url: string; headers: Record<string, string> };
const external = {
  credentials: "omit",
  cache: "no-store",
  redirect: "error",
  referrerPolicy: "no-referrer",
} as const;
export async function uploadVoice(item: Outgoing, store: Device) {
  if (!item.voice) throw Error("Missing attachment");
  const { bytes, digest } = item.voice;
  const ref = { room: item.room, clientId: item.id, digest };
  const session = store.user.sessionId;
  const ticket = await request<Ticket>(
    "voice",
    { action: "prepare", ...ref, bytes },
    session,
  );
  if (ticket.kind === "ready") return;
  const data = await store.clip(item.id);
  if (!data) throw new RequestError(409, "Локальная запись недоступна");
  if (ticket.kind === "s3") {
    const result = await fetch(ticket.url, {
      ...external,
      method: "PUT",
      headers: ticket.headers,
      body: new Uint8Array(base64url.decode(data)),
      signal: AbortSignal.timeout(60000),
    });
    // A previous upload may have succeeded just before the response was lost.
    if (!result.ok && result.status !== 412) {
      if (result.status >= 500 || [408, 429, 409].includes(result.status))
        throw Error("Retry upload");
      throw new RequestError(
        409,
        "Хранилище отклонило запись. Повторите загрузку.",
      );
    }
  }
  await request(
    "voice",
    {
      action: "finish",
      ...ref,
      data: ticket.kind === "database" ? data : undefined,
    },
    session,
  );
}

export async function playVoice(
  store: Device,
  room: string,
  m: Message,
  text: string,
) {
  const info = manifest.parse(JSON.parse(text));
  if (!m.voice) throw Error("Missing digest");
  const cached = await store.cachedVoice(m.voice).catch(() => undefined);
  let data: ArrayBuffer;
  if (cached) data = new Uint8Array(base64url.decode(cached)).buffer;
  else {
    const result = await request<{ data: string } | { url: string }>(
      "voice",
      { action: "read", room, sender: m.sender, clientId: m.clientId },
      store.user.sessionId,
    );
    if ("url" in result) {
      const response = await fetch(result.url, {
        ...external,
        signal: AbortSignal.timeout(60000),
      });
      if (
        !response.ok ||
        Number(response.headers.get("content-length")) !== info.samples * 2 + 16
      )
        throw Error("Download failed");
      data = await response.arrayBuffer();
    } else data = new Uint8Array(base64url.decode(result.data)).buffer;
  }
  if (
    data.byteLength !== info.samples * 2 + 16 ||
    (await digest(data)) !== m.voice
  )
    throw Error("Invalid attachment");
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(base64url.decode(info.key)),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  const pcm = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(base64url.decode(info.iv)),
      additionalData: binding(room, m.sender, m.clientId),
    },
    key,
    data,
  );
  if (!cached)
    void store
      .cacheVoice(m.voice, base64url.encode(new Uint8Array(data)))
      .catch(() => {});
  return wav(pcm);
}
