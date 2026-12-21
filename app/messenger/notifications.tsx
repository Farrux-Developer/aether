import { useEffect, useState } from "react";
import { Bell, BellOff, X } from "lucide-react";
import { base64url } from "jose";
import { request, RequestError } from "./client";
import type { Device } from "@/lib/chat/offline";
import type { Room } from "@/lib/chat/types";

type Settings = { key: string | null; id: string | null };
type State = Settings & {
  registration?: ServiceWorkerRegistration;
  denied: boolean;
};

export async function clearNotifications() {
  if (!("serviceWorker" in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return;
  const notifications = (await reg.getNotifications?.().catch(() => [])) ?? [];
  for (const notification of notifications)
    if (notification.tag.startsWith("aether-")) notification.close();
  await (await reg.pushManager?.getSubscription())?.unsubscribe();
}

export function Notifications({
  session,
  store,
  rooms,
  wake,
  close,
}: {
  session: string;
  store?: Device;
  rooms: Room[];
  wake: () => void;
  close: () => void;
}) {
  const [state, setState] = useState<State>();
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let stopped = false;
    async function load() {
      const available =
        store &&
        "Notification" in window &&
        "PushManager" in window &&
        "serviceWorker" in navigator;
      const registration = available
        ? await navigator.serviceWorker.getRegistration()
        : undefined;
      const settings = await request<Settings>("push", undefined, session);
      const denied = available ? Notification.permission === "denied" : false;
      // The browser can discard an endpoint independently of the server.
      if (settings.id && registration?.active && !denied) {
        const current = await registration.pushManager.getSubscription();
        if (
          !current ||
          (current.expirationTime && current.expirationTime <= Date.now())
        ) {
          settings.id = null;
        }
      }
      if (stopped) return;
      setState({ ...settings, registration, denied });
    }
    load().catch(() => {
      if (!stopped)
        setError("Не удалось загрузить настройки. Проверьте соединение.");
    });
    return () => {
      stopped = true;
    };
  }, [session, store]);

  async function perform(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setInfo("");
    try {
      await fn();
    } catch (e) {
      setError(
        e instanceof RequestError
          ? e.message
          : "Не удалось обновить уведомления. Проверьте разрешение и соединение.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function enable() {
    if (!state?.key || !state.registration || !store) return;
    // iOS requires this call to be directly triggered by the user's tap.
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      setState({ ...state, denied: permission === "denied" });
      if (permission !== "denied")
        setInfo("Запрос закрыт. Уведомления выключены.");
      return;
    }
    const manager = state.registration.pushManager;
    // This button is available only for a new or stale subscription.
    // A 410 response may have invalidated an endpoint still cached locally.
    const previous = await manager.getSubscription();
    if (previous) await previous.unsubscribe();
    const subscription = await manager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array(base64url.decode(state.key)),
    });
    const { id } = await request<{ id: string }>(
      "push",
      {
        action: "subscribe",
        key: state.key,
        subscription: subscription.toJSON(),
      },
      session,
    );
    try {
      await store.bindPush(id);
    } catch (e) {
      await request("push", { action: "unsubscribe" }, session).catch(() => {});
      throw e;
    }
    setState({ ...state, id, denied: false });
  }
  async function disable() {
    if (!state) return;
    await request("push", { action: "unsubscribe" }, session);
    await store?.bindPush(null);
    await clearNotifications().catch(() => {});
    setState({ ...state, id: null });
  }
  async function mute(room: Room) {
    await request(
      "push",
      { action: "mute", room: room.id, muted: !room.muted },
      session,
    );
    wake();
    setInfo(
      room.muted
        ? "Уведомления диалога разрешены."
        : "Уведомления диалога отключены.",
    );
  }
  const personal = rooms.filter((r) => r.peer);
  return (
    <div className="overlay">
      <section
        className="devices push-settings"
        role="dialog"
        aria-modal="true"
        aria-label="Уведомления"
      >
        <header>
          <h2>Уведомления</h2>
          <button title="Закрыть" onClick={close} disabled={busy}>
            <X />
          </button>
        </header>
        <p>
          На этом устройстве появится «Новое сообщение» без имени и текста.
          Нажатие откроет личный диалог.
        </p>
        {!state && !error && <p>Проверка настроек…</p>}
        {state && (
          <>
            {!state.key ? (
              <p>На сервере ещё не настроен Web Push.</p>
            ) : !state.registration?.active ? (
              <p>
                Нужен браузер с Web Push и локальным хранилищем. На iOS 16.4 и
                новее добавьте Aether на экран «Домой» и откройте оттуда.
              </p>
            ) : state.denied ? (
              <p>
                Браузер запретил уведомления. Разрешите их в настройках сайта и
                снова откройте этот раздел.
              </p>
            ) : (
              !state.id && (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() => perform(enable)}
                >
                  <Bell />
                  Включить на устройстве
                </button>
              )
            )}
            {state.id && (
              <button
                className="link"
                disabled={busy}
                onClick={() => perform(disable)}
              >
                <BellOff />
                Отключить на устройстве
              </button>
            )}
            {!!personal.length && (
              <>
                <h3>Личные диалоги</h3>
                <small>
                  Эти настройки действуют на всех ваших устройствах.
                </small>
                {personal.map((r) => (
                  <button
                    key={r.id}
                    className="mute-row"
                    disabled={busy}
                    aria-pressed={!r.muted}
                    aria-label={"Уведомления от " + r.name}
                    onClick={() => perform(() => mute(r))}
                  >
                    <span className="truncate">{r.name}</span>
                    {r.muted ? (
                      <>
                        <BellOff />
                        Тихо
                      </>
                    ) : (
                      <>
                        <Bell />
                        Вкл.
                      </>
                    )}
                  </button>
                ))}
              </>
            )}
          </>
        )}
        {info && <p role="status">{info}</p>}
        {error && (
          <p role="alert" className="danger">
            {error}
          </p>
        )}
      </section>
    </div>
  );
}
