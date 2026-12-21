import { useEffect, useRef, useState } from "react";
import type { Device, Outgoing } from "@/lib/chat/offline";
import { request, RequestError } from "./client";

import { uploadVoice } from "./voice-data";
import { GLOBAL } from "@/lib/chat/types";
import type { Security } from "./security";
export const storageWarning =
  "Не удалось сохранить данные на устройстве. Проверьте свободное место.";

export function useOutbox(
  store: Device | undefined,
  security: Security | undefined,
  wake: () => void,
  report: (text: string) => void,
) {
  const [items, setItems] = useState<Outgoing[]>([]);
  const [retrying, setRetrying] = useState(false);
  const trigger = useRef(() => {});
  useEffect(() => {
    if (!store) return;
    const current = store;
    const session = store.user.sessionId;
    let stopped = false,
      running = false,
      again = false,
      retries = 0;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const entries = await current.pending();
      if (!stopped) setItems(entries);
      return entries;
    }
    async function flush() {
      const entries = await refresh();
      if (stopped || !navigator.onLine) return;
      for (const item of entries) {
        if (stopped || !navigator.onLine) return;
        if (item.error) continue;
        try {
          const base = { room: item.room, clientId: item.id };
          if (item.room === GLOBAL) {
            await request(
              "rtc/send",
              { ...base, kind: "message", body: item.body },
              session,
            );
          } else {
            if (!security)
              throw new RequestError(409, "Локальные ключи недоступны");
            const packet = await security.packet(item);
            if (item.voice) await uploadVoice(item, current);
            await request(
              "rtc/send",
              { ...base, kind: "encrypted", packet, voice: item.voice?.digest },
              session,
            );
          }
        } catch (e) {
          if (stopped) return;
          if (e instanceof RequestError && e.status === 401) return;
          if (
            e instanceof RequestError &&
            e.status < 500 &&
            ![408, 429].includes(e.status)
          ) {
            const failed = { ...item, packet: undefined, error: e.message };
            wake();
            await current.update(item.id, failed);
            if (!stopped)
              setItems((prev) =>
                prev.map((m) => (m.id === item.id ? failed : m)),
              );
            continue;
          }
          // Lost HTTP replies may follow a committed INSERT. Always reuse clientId.
          retries++;
          setRetrying(true);
          timer = setTimeout(
            run,
            Math.min(60000, 1000 * 2 ** Math.min(retries, 6)),
          );
          return;
        }
        await current.update(item.id);
        wake();
        if (!stopped) setItems((prev) => prev.filter((m) => m.id !== item.id));
        retries = 0;
      }
      if (!stopped) setRetrying(false);
    }
    async function run() {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      clearTimeout(timer);
      try {
        if (navigator.locks)
          await navigator.locks.request("aether-send-" + session, flush);
        else await flush();
      } catch {
        if (!stopped) report(storageWarning);
      } finally {
        running = false;
        if (again) {
          again = false;
          void run();
        }
      }
    }
    trigger.current = run;
    const channel =
      typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("aether-device")
        : null;
    if (channel)
      channel.onmessage = ({ data }) => {
        if (data.kind === "outbox" && data.session === session) {
          void run();
          wake();
        }
      };
    void run();
    window.addEventListener("online", run);
    window.addEventListener("focus", run);
    return () => {
      stopped = true;
      clearTimeout(timer);
      channel?.close();
      window.removeEventListener("online", run);
      window.removeEventListener("focus", run);
    };
  }, [store, security, wake, report]);
  async function change(item: Outgoing, retry: boolean) {
    try {
      await store?.update(
        item.id,
        retry ? { ...item, error: undefined } : undefined,
      );
      trigger.current();
    } catch {
      report(storageWarning);
    }
  }
  return { items, retrying, change, run: () => trigger.current() };
}
