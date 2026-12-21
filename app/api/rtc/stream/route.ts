import { Client } from "pg";
import { protectedRoute, limit } from "@/lib/chat/server";
import { GLOBAL } from "@/lib/chat/types";

// Notifications contain hints only. Each sync independently checks the session
// and room membership, including after a missed NOTIFY or instance restart.
type Subscriber = { user: string; send: () => void; close: () => void };
const subscribers = new Set<Subscriber>();
let listening: Promise<Client> | undefined;
function listen(connectionString: string) {
  if (!listening) {
    const client = new Client({
      connectionString,
      connectionTimeoutMillis: 5000,
    });
    const disconnect = () => {
      if (listening !== current) return;
      listening = undefined;
      for (const sub of subscribers) sub.close();
      void client.end().catch(() => {});
    };
    client.on("notification", ({ payload }) => {
      if (!payload) return;
      let ids: unknown;
      try {
        ids = JSON.parse(payload);
      } catch {
        return;
      }
      if (!Array.isArray(ids)) return;
      for (const sub of subscribers)
        if (ids.includes(GLOBAL) || ids.includes(sub.user)) sub.send();
    });
    client.on("error", disconnect);
    client.on("end", disconnect);
    const current = client
      .connect()
      .then(() => client.query("LISTEN aether_changes"))
      .then(() => client)
      .catch((e) => {
        disconnect();
        throw e;
      });
    listening = current;
  }
  return listening;
}

export const maxDuration = 60;
export const GET = protectedRoute(async (req, user) => {
  if (!process.env.LISTEN_DATABASE_URL)
    return new Response(null, { status: 204 });
  await limit("subscribe:" + user.id, 30);
  await listen(process.env.LISTEN_DATABASE_URL);
  const enc = new TextEncoder();
  let cleanup: () => void;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const send = (data: string) => {
        if (!closed) controller.enqueue(enc.encode(data));
      };
      const heartbeat = setInterval(() => send(": heartbeat\n\n"), 15000);
      const timeout = setTimeout(() => cleanup(), 48000);
      const sub = {
        user: user.id,
        send: () => send("data: sync\n\n"),
        close: () => cleanup(),
      };
      cleanup = () => {
        if (closed) return;
        closed = true;
        subscribers.delete(sub);
        clearInterval(heartbeat);
        clearTimeout(timeout);
        req.signal.removeEventListener("abort", cleanup);
        try {
          controller.close();
        } catch {
          /* Already cancelled */
        }
      };
      if (req.signal.aborted) return cleanup();
      subscribers.add(sub);
      req.signal.addEventListener("abort", cleanup);
      sub.send();
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" },
  });
});
