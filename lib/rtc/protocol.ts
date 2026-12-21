import { CompactSign, compactVerify, importJWK } from "jose";
import { z } from "zod";
import type { PublicDevice, SecretDevice } from "@/lib/chat/envelope";

export type CallStatus =
  | "ringing"
  | "connecting"
  | "active"
  | "missed"
  | "busy"
  | "declined"
  | "failed"
  | "ended";
export type Ring = {
  id: string;
  room: string;
  video: boolean;
  remaining: number;
};
export type Entry = {
  id: string;
  room: string;
  video: boolean;
  outgoing: boolean;
  status: CallStatus;
  time: string;
  seconds: number;
  unread: boolean;
};
export type Summary = { incoming: Ring | null; recent: Entry[] };
export type Wire = {
  status: CallStatus;
  revision: number;
  restart: boolean;
  offer: string | null;
  answer: string | null;
};
export type Context = {
  id: string;
  room: string;
  sender: string;
  recipient: string;
  video: boolean;
  revision: number;
  side: "offer" | "answer";
};
const encoder = new TextEncoder();
const description = z.strictObject({
  id: z.uuid(),
  room: z.uuid(),
  sender: z.uuid(),
  recipient: z.uuid(),
  video: z.boolean(),
  revision: z.number().int().positive(),
  side: z.enum(["offer", "answer"]),
  sdp: z.string().max(32000).startsWith("v=0").includes("a=fingerprint:"),
});
export async function signCall(
  device: SecretDevice,
  context: Context,
  sdp: string,
) {
  if (device.public.owner !== context.sender) throw Error("Invalid caller");
  return new CompactSign(
    encoder.encode(JSON.stringify(description.parse({ ...context, sdp }))),
  )
    .setProtectedHeader({
      typ: "aether-call-v1",
      alg: "ES256",
      kid: device.public.id,
    })
    .sign(await importJWK(device.sign, "ES256"));
}
export async function verifyCall(
  key: PublicDevice,
  context: Context,
  token: string,
) {
  const { protectedHeader, payload } = await compactVerify(
    token,
    await importJWK(key.sign, "ES256"),
    { algorithms: ["ES256"] },
  );
  if (
    protectedHeader.typ !== "aether-call-v1" ||
    protectedHeader.kid !== key.id ||
    key.owner !== context.sender
  )
    throw Error("Invalid signer");
  const data = description.parse(JSON.parse(new TextDecoder().decode(payload)));
  for (const name of Object.keys(context) as (keyof Context)[])
    if (data[name] !== context[name]) throw Error("Wrong call context");
  return data.sdp;
}
