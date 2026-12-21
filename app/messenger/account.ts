import { clearNotifications } from "./notifications";
import { useEffect, useState } from "react";
import { type Session, GLOBAL } from "@/lib/chat/types";
import {
  remember,
  restore,
  forget,
  pendingLogout,
  finishLogout,
  type Device,
} from "@/lib/chat/offline";
import { request, RequestError } from "./client";

import { Security } from "./security";
type Initial = Awaited<ReturnType<Device["initial"]>>;
export type Account = {
  user: Session;
  store?: Device;
  security?: Security;
  initial: Initial;
};
async function account(user: Session, local?: Device): Promise<Account> {
  try {
    const store = local ?? (await remember(user));
    const security = await Security.open(store).catch(() => undefined);
    if (security && !local) await security.publish().catch(() => {});
    return { user, store, security, initial: await store.initial() };
  } catch {
    if (local) throw Error("Offline cache unavailable");
    // A browser may disallow IndexedDB. Online chat should still work.
    return { user, initial: { rooms: [], selected: GLOBAL, drafts: {} } };
  }
}
async function revokePending() {
  const sid = await pendingLogout().catch(() => undefined);
  if (!sid) return;
  try {
    await request("auth/session", { id: sid }, sid, "DELETE");
  } catch (e) {
    if (!(e instanceof RequestError && e.status === 401)) throw e;
  }
  await finishLogout(sid);
}
async function bootstrap() {
  await revokePending();
  let user: Session;
  try {
    user = await request<Session>("auth/session");
  } catch (e) {
    if (e instanceof RequestError && e.status < 500) {
      if (e.status === 401) await forget().catch(() => {});
      throw e;
    }
    const local = await restore();
    if (!local) throw e;
    return account(local.user, local);
  }
  return account(user);
}
export function useAccount() {
  const [active, setActive] = useState<Account | null>();
  const [warning, setWarning] = useState("");
  useEffect(() => {
    let stopped = false;
    bootstrap()
      .then((value) => {
        if (!stopped) setActive(value);
      })
      .catch((e) => {
        if (stopped) return;
        setWarning(
          e.status === 401
            ? ""
            : e instanceof RequestError
              ? e.message
              : "Для первого входа подключитесь к сети.",
        );
        setActive(null);
      });
    const onOnline = () => {
      void revokePending().catch(() => {});
    };
    window.addEventListener("online", onOnline);
    return () => {
      stopped = true;
      window.removeEventListener("online", onOnline);
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    const { sessionId, expiresAt } = active.user;
    function clear() {
      setActive(null);
      setWarning("Сессия завершена. Войдите снова.");
      void forget(sessionId).catch(() => {});
    }
    function expired(e: Event) {
      if ((e as CustomEvent).detail === sessionId) clear();
    }
    const channel =
      typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("aether-device")
        : null;
    if (channel)
      channel.onmessage = ({ data }) => {
        if (data.kind === "session" && data.session !== sessionId) clear();
      };
    const expiry = setTimeout(
      clear,
      Math.max(0, Date.parse(expiresAt) - Date.now()),
    );
    window.addEventListener("aether:expired", expired);
    return () => {
      clearTimeout(expiry);
      window.removeEventListener("aether:expired", expired);
      channel?.close();
    };
  }, [active]);
  async function logout() {
    if (!active) return;
    const id = active.user.sessionId;
    let deferred = false;
    try {
      await request("auth/session", { id }, id, "DELETE");
    } catch (e) {
      if (e instanceof RequestError && e.status === 401) return;
      if (!active.store) throw e;
      deferred = true;
    }
    void clearNotifications().catch(() => {});
    if (active.store) await forget(id, deferred);
    else await forget(id).catch(() => {});
    setWarning(
      deferred
        ? "Данные удалены с устройства. Сеанс на сервере закроется при подключении."
        : "",
    );
    setActive(null);
  }
  return {
    active,
    warning,
    logout,
    login: async (user: Session) => setActive(await account(user)),
  };
}
