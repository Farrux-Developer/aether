import { useEffect, useRef, useState } from "react";
import { Mic, Play, Send, Square, Trash2 } from "lucide-react";
import type { Device } from "@/lib/chat/offline";
import {
  duration,
  normalize,
  queueVoice,
  secondsLimit,
  timecode,
  wav,
} from "./voice-data";

function Audio({
  source,
  preview = false,
}: {
  source: Blob;
  preview?: boolean;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const player = audio.current!;
    const url = URL.createObjectURL(source);
    player.src = url;
    if (!preview)
      void player.play().catch(() => {
        /* Safari may require a tap on the native controls. */
      });
    return () => {
      player.pause();
      player.removeAttribute("src");
      player.load();
      URL.revokeObjectURL(url);
    };
  }, [source, preview]);
  return (
    <audio
      ref={audio}
      controls
      preload="metadata"
      aria-label={preview ? "Предпросмотр записи" : "Голосовое сообщение"}
    />
  );
}

export function VoicePlayer({
  text,
  load,
}: {
  text: string;
  load: () => Promise<Blob>;
}) {
  const [source, setSource] = useState<Blob>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const length = duration(text);
  if (!length) return <p className="danger">Неверный формат записи</p>;
  return (
    <div className="voice-player">
      {source ? (
        <Audio source={source} />
      ) : (
        <button
          disabled={loading}
          onClick={async () => {
            setLoading(true);
            setFailed(false);
            try {
              setSource(await load());
            } catch {
              setFailed(true);
            } finally {
              setLoading(false);
            }
          }}
        >
          <Play fill="currentColor" />
          <span>
            {loading
              ? "Загрузка…"
              : failed
                ? "Повторить загрузку"
                : "Голосовое сообщение"}
          </span>
          <span>{timecode(length)}</span>
        </button>
      )}
      {failed && <small role="alert">Запись недоступна или повреждена</small>}
    </div>
  );
}

type Capture = {
  stream?: MediaStream;
  recorder?: MediaRecorder;
  timer?: ReturnType<typeof setInterval>;
};
function release(capture?: Capture | null) {
  if (!capture) return;
  clearInterval(capture.timer);
  const recorder = capture.recorder;
  try {
    if (recorder && recorder.state !== "inactive") recorder.stop();
  } finally {
    capture.stream?.getTracks().forEach((track) => track.stop());
  }
}

export function VoiceComposer({
  store,
  room,
  sent,
  report,
}: {
  store: Device;
  room: string;
  sent: () => void;
  report: (text: string) => void;
}) {
  const active = useRef<Capture | null>(null);
  const [phase, setPhase] = useState<
    "idle" | "asking" | "recording" | "encoding" | "review" | "saving"
  >("idle");
  const [elapsed, setElapsed] = useState(0);
  const [clip, setClip] = useState<{ pcm: ArrayBuffer; preview: Blob }>();
  function cancel() {
    const current = active.current;
    active.current = null;
    release(current);
    setClip(undefined);
    setPhase("idle");
  }
  useEffect(() => {
    const hide = () => {
      if (document.hidden && active.current?.recorder?.state === "recording")
        release(active.current);
      if (document.hidden && active.current && !active.current.stream) cancel();
    };
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      const current = active.current;
      active.current = null;
      release(current);
    };
  }, []);
  async function start() {
    if (active.current) return;
    if (
      typeof MediaRecorder === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof OfflineAudioContext === "undefined"
    ) {
      report(
        "Запись недоступна. Нужен HTTPS и браузер с поддержкой записи звука.",
      );
      return;
    }
    const current: Capture = {};
    active.current = current;
    setElapsed(0);
    setPhase("asking");
    report("");
    try {
      current.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true },
        video: false,
      });
      if (current !== active.current) {
        release(current);
        return;
      }
      const mimeType = [
        "audio/webm;codecs=opus",
        "audio/mp4",
        "audio/ogg;codecs=opus",
        "audio/webm",
      ].find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(current.stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: 64000,
      });
      current.recorder = recorder;
      const parts: Blob[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size && active.current === current) parts.push(e.data);
      };
      recorder.onerror = () => {
        if (active.current !== current) return;
        cancel();
        report("Ошибка записи. Проверьте микрофон.");
      };
      recorder.onstop = async () => {
        release(current);
        if (active.current !== current) return;
        setPhase("encoding");
        try {
          const pcm = await normalize(
            new Blob(parts, { type: recorder.mimeType }),
          );
          if (active.current !== current) return;
          setClip({ pcm, preview: wav(pcm) });
          setPhase("review");
        } catch {
          if (active.current !== current) return;
          cancel();
          report(
            "Не удалось обработать запись. Попробуйте записать чуть дольше.",
          );
        }
      };
      recorder.start();
      const since = performance.now();
      current.timer = setInterval(() => {
        const elapsed = (performance.now() - since) / 1000;
        setElapsed(Math.floor(elapsed));
        if (elapsed >= secondsLimit) release(current);
      }, 200);
      setPhase("recording");
    } catch (e) {
      if (active.current !== current) return;
      cancel();
      report(
        e instanceof DOMException && e.name === "NotAllowedError"
          ? "Разрешите доступ к микрофону в настройках сайта."
          : "Микрофон недоступен. Проверьте подключение и разрешение.",
      );
    }
  }
  async function send() {
    if (!clip || phase !== "review") return;
    setPhase("saving");
    try {
      await queueVoice(store, room, clip.pcm);
      cancel();
      sent();
    } catch {
      setPhase("review");
      report("Не удалось сохранить запись. Проверьте свободное место.");
    }
  }
  if (phase === "idle")
    return (
      <button
        type="button"
        title="Записать голосовое сообщение"
        onClick={start}
      >
        <Mic />
      </button>
    );
  return (
    <div className="record-bar">
      <button
        type="button"
        disabled={phase === "saving"}
        title="Отменить запись"
        onClick={cancel}
      >
        <Trash2 />
      </button>
      {clip ? (
        <Audio source={clip.preview} preview />
      ) : (
        <span className="record-time">
          {phase === "asking" ? (
            "Доступ к микрофону…"
          ) : phase === "recording" ? (
            <>
              <i />
              {timecode(elapsed)} / {timecode(secondsLimit)}
            </>
          ) : (
            "Обработка…"
          )}
        </span>
      )}
      {phase === "recording" && (
        <button
          type="button"
          className="stop-recording"
          title="Остановить запись"
          onClick={() => release(active.current)}
        >
          <Square fill="currentColor" />
        </button>
      )}
      {clip && (
        <button
          type="button"
          className="primary"
          title="Отправить голосовое сообщение"
          disabled={phase === "saving"}
          onClick={send}
        >
          <Send />
        </button>
      )}
    </div>
  );
}
