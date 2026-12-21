"use client";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Bell,
  BellOff,
  Send,
  Phone,
  Video,
  LogOut,
  ShieldBan,
  MonitorSmartphone,
  X,
  Menu,
  WifiOff,
  Clock3,
  CloudAlert,
} from "lucide-react";
import { GLOBAL, type Device } from "@/lib/chat/types";
import { request, RequestError, useChat } from "./client";
import { Notifications } from "./notifications";
import { VoiceComposer } from "./voice";
import { useInstall } from "./install";
import { useAccount, type Account } from "./account";
import { useOutbox, storageWarning } from "./outbox";
import type { Draft } from "@/lib/chat/offline";
import { useCalls } from "./calls";

import { SecurityPanel, PrivateText, Recovery } from "./privacy";
const reason = (err: unknown) =>
  err instanceof RequestError
    ? err.message
    : "Нет соединения. Повторите попытку.";
const clock = (date: string) =>
  new Date(date).toLocaleTimeString("ru", {
    hour: "2-digit",
    minute: "2-digit",
  });
import { SignIn } from "./sign-in";
import { brand, Avatar, Planet, Profile } from "./atmosphere";
export default function Messenger() {
  const install = useInstall();
  const { active, login, logout, warning } = useAccount();
  if (active === undefined) return <main className="center">{brand}</main>;
  if (!active)
    return <SignIn initial={warning} onLogin={login} install={install} />;
  return (
    <Chat
      key={active.user.sessionId}
      account={active}
      onLogout={logout}
      install={install}
    />
  );
}

function Chat({
  account,
  onLogout,
  install,
}: {
  account: Account;
  onLogout: () => Promise<void>;
  install: ReactNode;
}) {
  const { user, store, security, initial } = account;
  const [generation, setGeneration] = useState(0);
  const session = user.sessionId;
  const [selected, setSelected] = useState(
    initial.rooms.find((r) => r.id === initial.selected)?.id ?? GLOBAL,
  );
  const [drawer, setDrawer] = useState(false);
  const [showPush, setShowPush] = useState(false);
  const [devices, setDevices] = useState<Device[]>();
  const [error, report] = useState("");
  const [drafts, setDrafts] = useState<Record<string, Draft>>(initial.drafts);
  const [sending, setSending] = useState(false);
  const [query, setQuery] = useState("");

  const {
    current,
    rooms,
    online,
    disconnected,
    wake,
    older,
    status,
    displayed,
    callLog,
  } = useChat(account, selected, report);
  const calls = useCalls(session, security, callLog, wake, report);
  const outbox = useOutbox(store, security, wake, report);
  const waiting = outbox.items.filter(
    (item) =>
      item.room === selected &&
      !current?.messages.some(
        (m) => m.sender === user.id && m.clientId === item.id,
      ),
  );
  const room = rooms.find((r) => r.id === selected);
  const presence = online.some((p) => p.id === room?.peer);
  const draft = drafts[selected];
  const locked =
    selected !== GLOBAL && (!security || !!status?.changed || !status?.code);
  const disabled =
    locked || !room || room.unavailable || (!store && disconnected);
  const list = useRef<HTMLDivElement>(null);
  const last = current?.messages.at(-1)?.seq;
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [selected, last, waiting.length]);
  const blockedCall = rooms.find(
    (r) => r.id === (calls.active || calls.incoming),
  )?.unavailable;
  useEffect(() => {
    if (blockedCall) calls.hangup();
  }, [blockedCall, calls]);
  function select(id: string) {
    report("");
    setSelected(id);
    void store?.select(id).catch(() => report(storageWarning));
    setDrawer(false);
  }
  useEffect(() => {
    // Resolve the fragment against the authenticated room list, including a
    // newly created DM that only arrives on the next sync.
    function navigate() {
      const id = location.hash.slice(6);
      if (
        !location.hash.startsWith("#chat=") ||
        !rooms.some((r) => r.peer && r.id === id)
      )
        return;
      history.replaceState(
        history.state,
        "",
        location.pathname + location.search,
      );
      setSelected(id);
      setDrawer(false);
      setShowPush(false);
      setDevices(undefined);
      void store?.select(id).catch(() => report(storageWarning));
      wake();
    }
    function receive(event: MessageEvent) {
      if (
        event.data?.kind !== "aether-open" ||
        !/^[0-9a-f-]{36}$/.test(event.data.room)
      )
        return;
      history.replaceState(history.state, "", "#chat=" + event.data.room);
      navigate();
      wake();
    }
    const timer = setTimeout(navigate, 0);
    window.addEventListener("hashchange", navigate);
    navigator.serviceWorker?.addEventListener("message", receive);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("hashchange", navigate);
      navigator.serviceWorker?.removeEventListener("message", receive);
    };
  }, [rooms, store, wake]);
  async function open(username: string) {
    try {
      const { id } = await request<{ id: string }>(
        "chat/rooms",
        { action: "open", username },
        session,
      );
      setQuery("");
      select(id);
      wake();
    } catch (e) {
      report(reason(e));
    }
  }
  async function revoke(id: string) {
    try {
      if (id === session) {
        if (
          outbox.items.length &&
          !confirm(
            "При выходе будут удалены неотправленные сообщения и черновики. Выйти?",
          )
        )
          return;
        if (
          security &&
          rooms.some((r) => r.peer && r.latest > 0) &&
          !confirm(
            "При выходе ключи истории будут удалены. Для восстановления понадобится резервная копия из раздела «Устройства». Выйти?",
          )
        )
          return;
        await onLogout();
        return;
      }
      await request("auth/session", { id }, session, "DELETE");
      setDevices((d) => d?.filter((x) => x.id !== id));
    } catch (e) {
      report(reason(e));
    }
  }
  async function send() {
    if (!draft?.body.trim() || sending || disabled) return;
    setSending(true);
    report("");
    try {
      if (store) {
        await store.enqueue({
          ...draft,
          room: selected,
          time: new Date().toISOString(),
        });
        outbox.run();
      } else if (selected === GLOBAL) {
        await request(
          "rtc/send",
          {
            kind: "message",
            room: selected,
            body: draft.body,
            clientId: draft.id,
          },
          session,
        );
        wake();
      }
      setDrafts((old) => {
        if (old[selected]?.id !== draft.id) return old;
        const next = { ...old };
        delete next[selected];
        return next;
      });
    } catch (e) {
      report(store ? storageWarning : reason(e));
    } finally {
      setSending(false);
    }
  }
  async function block() {
    if (!room) return;
    try {
      await request(
        "chat/rooms",
        { action: "block", room: selected, blocked: !room.blocked },
        session,
      );
      wake();
    } catch (e) {
      report(reason(e));
    }
  }
  return (
    <main className="workspace">
      {drawer && (
        <button
          className="scrim"
          aria-label="Закрыть меню"
          onClick={() => setDrawer(false)}
        />
      )}
      <aside
        onKeyDown={(e) => {
          if (
            e.key === "Escape" &&
            drawer &&
            !e.currentTarget.querySelector("dialog[open]")
          )
            setDrawer(false);
        }}
        className={drawer ? "visible" : ""}
      >
        {brand}
        <form
          className="search"
          onSubmit={(e) => {
            e.preventDefault();
            void open(query);
          }}
        >
          <input
            disabled={disconnected}
            placeholder="Найти по имени"
            aria-label="Найти по имени"
            value={query}
            maxLength={32}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            title="Открыть диалог"
            disabled={!query.trim() || disconnected}
          >
            <ArrowRight />
          </button>
        </form>
        <nav>
          <h3>Диалоги</h3>
          {rooms.map((r) => (
            <button
              className={"row " + (selected === r.id ? "selected" : "")}
              aria-current={selected === r.id ? "true" : undefined}
              key={r.id}
              onClick={() => select(r.id)}
            >
              <Avatar name={r.name} global={!r.peer} />
              <span className="truncate">{r.name}</span>
              {outbox.items.some((m) => m.room === r.id) && (
                <Clock3 aria-label="Есть сообщения в очереди" />
              )}
              {r.muted && <BellOff aria-label="Без уведомлений" />}
              {r.unread > 0 && <span className="count">{r.unread}</span>}
            </button>
          ))}
          {online.length > 0 && <h3>В сети · {online.length}</h3>}
          {online.map((u) => (
            <button className="row" key={u.id} onClick={() => open(u.username)}>
              <i />
              {u.username}
            </button>
          ))}
        </nav>
        {calls.journal(rooms, select)}
        {install}
        <footer>
          <Profile name={user.username} />
          <button
            title="Уведомления"
            disabled={disconnected}
            onClick={() => setShowPush(true)}
          >
            <Bell />
          </button>
          <button
            disabled={disconnected}
            title="Устройства"
            onClick={() =>
              request<Device[]>("auth/devices", undefined, session)
                .then(setDevices)
                .catch((e) => report(reason(e)))
            }
          >
            <MonitorSmartphone />
          </button>
          <button title="Выйти" onClick={() => revoke(session)}>
            <LogOut />
          </button>
        </footer>
      </aside>
      <section className="conversation">
        <header>
          <button
            className="mobile"
            title="Диалоги"
            onClick={() => setDrawer(true)}
          >
            <Menu />
          </button>
          {room && <Avatar name={room.name} global={!room.peer} />}
          <div className="title">
            <h2 className="truncate">{room?.name ?? "Загрузка…"}</h2>
            <small>
              {disconnected
                ? "Нет соединения"
                : selected === GLOBAL
                  ? "Виден всем · без E2EE"
                  : room?.unavailable
                    ? "Диалог заблокирован"
                    : presence
                      ? "В сети"
                      : "Не в сети"}
            </small>
          </div>
          {room?.peer && (
            <>
              <button
                title="Аудиозвонок"
                disabled={
                  disconnected ||
                  locked ||
                  !!calls.active ||
                  !!calls.incoming ||
                  room.unavailable
                }
                onClick={() => calls.start(selected, false)}
              >
                <Phone />
              </button>
              <button
                title="Видеозвонок"
                disabled={
                  disconnected ||
                  locked ||
                  !!calls.active ||
                  !!calls.incoming ||
                  room.unavailable
                }
                onClick={() => calls.start(selected, true)}
              >
                <Video />
              </button>
              <button
                title={room.blocked ? "Разблокировать" : "Заблокировать"}
                disabled={disconnected}
                className={room.blocked ? "danger" : ""}
                onClick={block}
              >
                <ShieldBan />
              </button>
            </>
          )}
        </header>
        {room?.peer &&
          (security ? (
            <SecurityPanel
              key={selected}
              status={status}
              disabled={disconnected}
              confirm={async () => {
                if (status) {
                  await security.confirm(status);
                  wake();
                }
              }}
            />
          ) : (
            <div role="alert" className="offline">
              Ключи недоступны. Для личных сообщений разрешите локальное
              хранилище и войдите снова.
            </div>
          ))}
        {(!store || disconnected || outbox.retrying) && (
          <div role="status" className="offline">
            {disconnected ? <WifiOff /> : <CloudAlert />}
            {!store
              ? "Локальное хранилище недоступно. Для отправки нужна сеть."
              : disconnected
                ? "Офлайн. Сообщения отправятся при подключении."
                : "Отправка задерживается. Повторим автоматически."}
            {outbox.retrying && !disconnected && (
              <button onClick={outbox.run}>Повторить</button>
            )}
          </div>
        )}
        {calls.panel(
          rooms.find((r) => r.id === (calls.active || calls.incoming))?.name ??
            "Звонок",
        )}
        <div className="messages" ref={list}>
          {current?.older && !disconnected && (
            <button
              className="link"
              onClick={() => older().catch((e) => report(reason(e)))}
            >
              Загрузить предыдущие
            </button>
          )}
          {disconnected && (!current || current.older) && (
            <small className="cached-note">
              {current
                ? "Показана сохранённая история"
                : "История ещё не загружена на это устройство"}
            </small>
          )}
          {current?.messages.length === 0 && !waiting.length && (
            <div className="empty">
              <Planet />
              <h2>Здесь пока тихо</h2>
              <small>Отправьте первое сообщение</small>
            </div>
          )}
          {current?.messages.map((m) => {
            const own = m.sender === user.id;
            return (
              <article key={m.seq} className={own ? "own" : ""}>
                {!own && selected === GLOBAL && (
                  <button
                    disabled={disconnected}
                    onClick={() => open(m.username)}
                  >
                    {m.username}
                  </button>
                )}
                {selected === GLOBAL ? (
                  <p>{m.body}</p>
                ) : (
                  <PrivateText
                    key={selected + ":" + generation}
                    displayed={displayed}
                    security={security}
                    status={status}
                    room={selected}
                    message={m}
                  />
                )}
                <small title={new Date(m.time).toLocaleString("ru")}>
                  {clock(m.time)}
                  {own &&
                    room?.peer &&
                    " · " +
                      (room.seen >= m.seq
                        ? "Прочитано"
                        : room.delivered >= m.seq
                          ? "Доставлено"
                          : "Отправлено")}
                </small>
              </article>
            );
          })}
          {waiting.map((item) => (
            <article key={item.id} className="own pending">
              <p>{item.body}</p>
              <small>
                {clock(item.time)} · {item.error ?? "В очереди"}
              </small>
              {item.error && (
                <div className="retry">
                  <button onClick={() => outbox.change(item, true)}>
                    Повторить
                  </button>
                  <button onClick={() => outbox.change(item, false)}>
                    Удалить
                  </button>
                </div>
              )}
            </article>
          ))}
        </div>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <input
            aria-label="Сообщение"
            placeholder={
              room?.unavailable ? "Отправка недоступна" : "Написать сообщение…"
            }
            disabled={disabled}
            maxLength={2000}
            value={draft?.body ?? ""}
            onChange={(e) => {
              const next = { body: e.target.value, id: crypto.randomUUID() };
              setDrafts((old) => ({ ...old, [selected]: next }));
              void store
                ?.draft(selected, next)
                .catch(() => report(storageWarning));
            }}
          />
          {room?.peer &&
            !disabled &&
            !calls.active &&
            !calls.incoming &&
            store && (
              <VoiceComposer
                key={selected}
                room={selected}
                store={store}
                sent={outbox.run}
                report={report}
              />
            )}
          <button
            className="primary"
            disabled={sending || !draft?.body.trim() || disabled}
            title="Отправить"
          >
            <Send />
          </button>
        </form>
      </section>
      {showPush && (
        <Notifications
          session={session}
          store={store}
          rooms={rooms}
          wake={wake}
          close={() => setShowPush(false)}
        />
      )}
      {devices && (
        <div className="overlay">
          <section className="devices" role="dialog" aria-label="Устройства">
            <header>
              <h2>Устройства</h2>
              <button title="Закрыть" onClick={() => setDevices(undefined)}>
                <X />
              </button>
            </header>
            {security && (
              <Recovery
                security={security}
                expiresAt={user.expiresAt}
                restored={() => setGeneration((v) => v + 1)}
              />
            )}
            {devices.map((d) => (
              <div key={d.id}>
                <p>{d.device}</p>
                <small>
                  {d.id === session
                    ? "Это устройство"
                    : new Date(d.lastSeen).toLocaleString("ru")}
                </small>
                <button className="link" onClick={() => revoke(d.id)}>
                  {d.id === session ? "Выйти" : "Завершить сеанс"}
                </button>
              </div>
            ))}
          </section>
        </div>
      )}
      {error && (
        <div role="alert" className="toast">
          {error}
          <button aria-label="Закрыть" onClick={() => report("")}>
            <X />
          </button>
        </div>
      )}
    </main>
  );
}
