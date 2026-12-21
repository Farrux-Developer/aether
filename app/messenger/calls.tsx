import { Avatar } from "./atmosphere";
import { useEffect, useRef, useState } from "react";
import {
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  PhoneMissed,
  Video,
  VideoOff,
  X,
  History,
} from "lucide-react";
import { CallManager, reason, type CallView } from "@/lib/rtc/call";
import type { Summary, Entry } from "@/lib/rtc/protocol";
import type { Room } from "@/lib/chat/types";
import type { Security } from "./security";
import { request } from "./client";

function Tile({
  stream,
  local = false,
  video,
}: {
  stream: MediaStream;
  local?: boolean;
  video: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    const el = ref.current!;
    el.srcObject = stream;
    void el.play().catch(() => {
      if (!local) setPaused(true);
    });
    return () => {
      el.srcObject = null;
    };
  }, [stream, local]);
  return (
    <>
      <video
        ref={ref}
        autoPlay
        playsInline
        muted={local}
        hidden={!video}
        className={local ? "self-view" : "peer-view"}
      />
      {paused && (
        <button
          onClick={() => ref.current?.play().then(() => setPaused(false))}
        >
          Включить звук
        </button>
      )}
    </>
  );
}
function time(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);
  return <span>{time(Math.max(0, Math.floor((now - since) / 1000)))}</span>;
}
const labels = {
  starting: "Подготовка…",
  ringing: "Идёт вызов…",
  connecting: "Подключение…",
  active: "На связи",
  recovering: "Восстанавливаем связь…",
};
function result(entry: Entry) {
  switch (entry.status) {
    case "missed":
      return entry.outgoing ? "Нет ответа" : "Пропущенный";
    case "declined":
      return "Отклонён";
    case "busy":
      return "Занято";
    case "failed":
      return "Соединение прервано";
    default:
      return (
        (entry.outgoing ? "Исходящий" : "Входящий") +
        " · " +
        time(entry.seconds)
      );
  }
}
export function useCalls(
  session: string,
  security: Security | undefined,
  log: Summary,
  wake: () => void,
  report: (message: string) => void,
) {
  const manager = useRef<CallManager | null>(null);
  const [view, setView] = useState<CallView>();
  const [dismissed, setDismissed] = useState("");
  const [history, setHistory] = useState(false);
  const ring = log.incoming;
  const incoming = !view && ring && ring.id !== dismissed ? ring : null;
  useEffect(() => {
    if (!ring) return;
    const timer = setTimeout(() => {
      setDismissed(ring.id);
      wake();
    }, ring.remaining);
    return () => clearTimeout(timer);
  }, [ring, wake]);
  useEffect(() => {
    function leave() {
      manager.current?.finish();
    }
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      const active = manager.current;
      manager.current = null;
      active?.finish();
    };
  }, [session]);
  function start(room: string, camera: boolean, accept = false) {
    if (manager.current || !security || (accept && !incoming)) return;
    const offer = accept ? incoming : null;
    report("");
    setHistory(false);
    const current = new CallManager({
      session,
      security,
      room,
      camera,
      incoming: !!offer,
      video: offer?.video ?? camera,
      id: offer?.id ?? crypto.randomUUID(),
      tab: crypto.randomUUID(),
      update: setView,
      done: (notice) => {
        if (manager.current !== current) return;
        manager.current = null;
        setView(undefined);
        if (notice) report(notice);
        wake();
      },
    });
    if (offer) setDismissed(offer.id);
    manager.current = current;
    void current.start();
  }
  function hangup() {
    if (manager.current) manager.current.finish();
    else if (incoming) {
      setDismissed(incoming.id);
      void request(
        "rtc/call",
        {
          action: "decline",
          room: incoming.room,
          id: incoming.id,
          tab: crypto.randomUUID(),
        },
        session,
      )
        .catch((e) => report(reason(e)))
        .finally(wake);
    }
  }
  function panel(name: string) {
    if (incoming)
      return (
        <section className="calls ringing" aria-label="Входящий звонок">
          <Avatar name={name} />
          <strong>
            {name} · {incoming.video ? "Видеозвонок" : "Аудиозвонок"}
          </strong>
          {security ? (
            <>
              <button
                className="accept"
                onClick={() => start(incoming.room, false, true)}
              >
                <Phone />
                Ответить
              </button>
              {incoming.video && (
                <button onClick={() => start(incoming.room, true, true)}>
                  <Video />С видео
                </button>
              )}
            </>
          ) : (
            <small>Для ответа нужны ключи устройства</small>
          )}
          <button className="end" onClick={hangup}>
            Отклонить
          </button>
        </section>
      );
    if (!view) return null;
    return (
      <section className="calls live-call" aria-label="Текущий звонок">
        <div className="call-state">
          <Avatar name={name} />
          <strong>{name}</strong>
          <span role="status">{labels[view.phase]}</span>
          {view.since && <Elapsed since={view.since} />}
          <small>{view.verified ? "Код сверен" : "Код не сверен"}</small>
        </div>
        {view.local && (
          <Tile
            stream={view.local}
            local
            video={!!view.local.getVideoTracks().length && !view.hidden}
          />
        )}
        {view.remote && <Tile stream={view.remote} video={view.video} />}
        <div className="call-actions">
          {view.local && (
            <button
              title={view.muted ? "Включить микрофон" : "Выключить микрофон"}
              onClick={() => manager.current?.mute()}
            >
              {view.muted ? <MicOff /> : <Mic />}
            </button>
          )}
          {!!view.local?.getVideoTracks().length && (
            <button
              title={view.hidden ? "Включить камеру" : "Выключить камеру"}
              onClick={() => manager.current?.camera()}
            >
              {view.hidden ? <VideoOff /> : <Video />}
            </button>
          )}
          <button className="end" title="Завершить звонок" onClick={hangup}>
            <PhoneOff />
          </button>
        </div>
      </section>
    );
  }
  function journal(rooms: Room[], select: (id: string) => void) {
    const missed = log.recent.filter((e) => e.unread);
    return (
      <>
        <button
          className="row call-history"
          title="История звонков"
          onClick={() => {
            setHistory(true);
            if (missed.length)
              void request(
                "rtc/call",
                { action: "seen", ids: missed.map((e) => e.id) },
                session,
              )
                .then(wake)
                .catch((e) => report(reason(e)));
          }}
        >
          <History />
          Звонки
          {!!missed.length && <span className="count">{missed.length}</span>}
        </button>
        {history && (
          <div className="overlay">
            <section
              className="devices"
              role="dialog"
              aria-label="История звонков"
            >
              <header>
                <h2>Звонки</h2>
                <button title="Закрыть" onClick={() => setHistory(false)}>
                  <X />
                </button>
              </header>
              {!log.recent.length && <p>Звонков пока нет</p>}
              {log.recent.map((entry) => (
                <button
                  className="row call-entry"
                  key={entry.id}
                  onClick={() => {
                    setHistory(false);
                    select(entry.room);
                  }}
                >
                  {entry.status === "missed" && !entry.outgoing ? (
                    <PhoneMissed className="danger" />
                  ) : entry.video ? (
                    <Video />
                  ) : (
                    <Phone />
                  )}
                  <span className="truncate">
                    {rooms.find((r) => r.id === entry.room)?.name ?? "Диалог"}
                    <small>{result(entry)}</small>
                  </span>
                  <small>
                    {new Date(entry.time).toLocaleString("ru", {
                      day: "numeric",
                      month: "short",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </small>
                </button>
              ))}
            </section>
          </div>
        )}
      </>
    );
  }
  return {
    start,
    hangup,
    panel,
    journal,
    incoming: incoming?.room,
    active: view?.room,
  };
}
