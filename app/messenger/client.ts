import { useCallback, useEffect, useRef, useState } from "react";
import type { Account } from "./account";
import type { History } from "@/lib/chat/offline";
import type { Message, Snapshot, User } from "@/lib/chat/types";

import type { KeyStatus } from "./security";
import { GLOBAL } from "@/lib/chat/types";
export class RequestError extends Error {
  constructor(
    public status: number,
    text: string,
  ) {
    super(text);
  }
}
export async function request<T>(
  path: string,
  body?: unknown,
  session?: string,
  method = body ? "POST" : "GET",
): Promise<T> {
  const response = await fetch("/api/" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(session ? { "x-aether-session": session } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    if (response.status === 401 && session)
      window.dispatchEvent(
        new CustomEvent("aether:expired", { detail: session }),
      );
    throw new RequestError(
      response.status,
      error?.error ?? "Сервис недоступен",
    );
  }
  return response.json();
}

export function useChat(
  account: Account,
  room: string,
  report: (text: string) => void,
) {
  const {
    user: { sessionId: session },
    store,
    security,
    initial: seed,
  } = account;
  const [rooms, setRooms] = useState(seed.rooms);
  const [online, setOnline] = useState<User[]>([]);
  const [disconnected, setDisconnected] = useState(() => !navigator.onLine);
  const [status, setStatus] = useState<KeyStatus>();
  const [history, setHistory] = useState<History>();
  const warn = useCallback(
    () => report("Не удалось сохранить историю на устройстве."),
    [report],
  );
  useEffect(() => {
    if (history && history.room === room)
      void store?.cache(history).catch(warn);
  }, [history, room, store, warn]);
  // A ciphertext placeholder or an unconfirmed signer is not a read message.
  const shown = useRef(new Map<string, number>());
  const displayed = useCallback((id: string, seq: number) => {
    if ((shown.current.get(id) ?? 0) < seq) shown.current.set(id, seq);
  }, []);
  const refresh = useRef<() => void>(() => {});
  const [callLog, setCallLog] = useState<Snapshot["calls"]>({
    incoming: null,
    recent: [],
  });
  const wake = useCallback(() => refresh.current(), []);
  useEffect(() => {
    let stopped = false,
      running = false,
      again = false,
      streaming = false;
    let timer: ReturnType<typeof setTimeout>;
    let after: number | undefined;
    let ready = false;
    const stream = new EventSource("/api/rtc/stream");
    function offline() {
      setDisconnected(true);
      clearTimeout(timer);
    }
    async function start() {
      try {
        const saved = await store?.history(room);
        const cached =
          room !== GLOBAL ? await security?.cached(room) : undefined;
        if (!stopped) setStatus(cached);
        if (stopped) return;
        if (saved) {
          setHistory(saved);
          after = saved.messages.at(-1)?.seq;
        }
      } catch {
        warn();
      }
      if (stopped) return;
      ready = true;
      void sync();
    }
    async function sync() {
      if (stopped || !ready) return;
      if (!navigator.onLine) {
        offline();
        return;
      }
      if (running) {
        again = true;
        return;
      }
      running = true;
      clearTimeout(timer);
      try {
        if (security)
          await security.publish().catch((e) => {
            if (e instanceof RequestError && e.status === 409)
              report(e.message);
          });
        const data = await request<Snapshot>(
          "chat/sync",
          {
            room,
            after,
            read:
              (room === GLOBAL ||
                (!!after && shown.current.get(room) === after)) &&
              document.visibilityState === "visible" &&
              document.hasFocus(),
          },
          session,
        );
        if (stopped) return;
        setCallLog(data.calls);
        setRooms(data.rooms);
        void store?.rooms(data.rooms).catch(warn);
        const peer = data.rooms.find((r) => r.id === room)?.peer;
        if (peer && security) {
          const value = await security.status(room, peer, data.keys);
          if (stopped) return;
          setStatus(value);
        }
        setOnline(data.online);
        setDisconnected(!navigator.onLine);
        const initial = after === undefined;
        if (initial || data.messages.length) {
          setHistory((prev) =>
            !initial && prev?.room === room
              ? { ...prev, messages: [...prev.messages, ...data.messages] }
              : { room, messages: data.messages, older: data.more },
          );
          after = data.messages.at(-1)?.seq ?? 0;
        }
        if (data.messages.length) again = true;
      } catch {
        if (!stopped) setDisconnected(true);
        again = false;
      } finally {
        running = false;
        if (!stopped && navigator.onLine) {
          timer = setTimeout(sync, again ? 60 : streaming ? 12000 : 2500);
          again = false;
        }
      }
    }
    stream.onopen = () => {
      streaming = true;
    };
    stream.onmessage = () => {
      void sync();
    };
    stream.onerror = () => {
      streaming = false;
      void sync();
    };
    refresh.current = sync;
    void start();
    window.addEventListener("offline", offline);
    window.addEventListener("focus", sync);
    window.addEventListener("online", sync);
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream.close();
      window.removeEventListener("offline", offline);
      window.removeEventListener("focus", sync);
      window.removeEventListener("online", sync);
    };
  }, [room, session, store, security, report, warn]);
  const current = history?.room === room ? history : undefined;
  async function older() {
    const before = current?.messages[0]?.seq;
    if (!before) return;
    const page = await request<{ messages: Message[]; more: boolean }>(
      "chat/sync",
      { room, before },
      session,
    );
    setHistory((prev) =>
      prev?.room === room && prev.messages[0]?.seq === before
        ? {
            room,
            messages: [...page.messages, ...prev.messages],
            older: page.more,
          }
        : prev,
    );
  }
  return {
    rooms,
    displayed,
    callLog,
    status: status?.room === room ? status : undefined,
    online: disconnected ? [] : online,
    disconnected,
    wake,
    current,
    older,
  };
}
