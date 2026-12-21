import { VoicePlayer } from "./voice";
import { useEffect, useState } from "react";
import { ShieldCheck, ShieldAlert, LockKeyhole } from "lucide-react";
import type { Message } from "@/lib/chat/types";
import type { KeyStatus, Security } from "./security";

export function PrivateText({
  message,
  displayed,
  security,
  room,
  status,
}: {
  message: Message;
  displayed: (room: string, seq: number) => void;
  security?: Security;
  room: string;
  status?: KeyStatus;
}) {
  const [text, setText] = useState<string | null>();
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    if (message.version !== 2 || !security) return;
    let disposed = false;
    security
      .read(room, message)
      .then((value) => {
        if (!disposed) setText(value);
      })
      .catch(() => {
        if (!disposed) setInvalid(true);
      });
    return () => {
      disposed = true;
    };
  }, [message, room, security]);
  const known = status?.accepted.includes(message.author?.id ?? "");
  const legacy = !message.version || message.version === 1;
  const visible = legacy || (!!known && !status?.changed && !!text && !invalid);
  useEffect(() => {
    if (visible) displayed(room, message.seq);
  }, [visible, displayed, room, message.seq]);
  if (legacy)
    return (
      <>
        <p>{message.body}</p>
        <small>Старая история · без E2EE</small>
      </>
    );
  if (!security) return <p>Нет доступа к локальным ключам</p>;
  if (invalid)
    return (
      <p className="danger">
        Не удалось проверить подпись или расшифровать сообщение
      </p>
    );
  if (!status || text === undefined) return <p>Проверка сообщения…</p>;
  if (text === null) return <p>Нет ключа для этой части истории</p>;
  if (status.changed) return <p>Сначала сверьте код безопасности</p>;
  const content = message.voice ? (
    <VoicePlayer text={text} load={() => security.voice(room, message, text)} />
  ) : (
    <p>{text}</p>
  );
  if (!known)
    return (
      <details>
        <summary className="danger">
          Отправитель не подтверждён. Показать сообщение
        </summary>
        {content}
      </details>
    );
  return (
    <>
      {content}
      {!status.ids.includes(message.author?.id ?? "") && (
        <small>Подпись прежнего устройства</small>
      )}
    </>
  );
}

export function SecurityPanel({
  status,
  confirm,
  disabled,
}: {
  status?: KeyStatus;
  confirm: () => Promise<void>;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const changed = status?.changed;
  const title = !status
    ? "Проверка ключей…"
    : !status.code
      ? "Ожидание ключа собеседника"
      : changed
        ? "Ключи устройств изменились"
        : status.verified
          ? "Код безопасности сверен"
          : "Сквозное шифрование · код не сверен";
  return (
    <div className={"security " + (changed ? "changed" : "")}>
      <button aria-expanded={open} onClick={() => setOpen(!open)}>
        {changed ? (
          <ShieldAlert />
        ) : status?.verified ? (
          <ShieldCheck />
        ) : (
          <LockKeyhole />
        )}
        {title}
      </button>
      {open && (
        <div>
          {status?.code ? (
            <>
              <p>
                Сравните все группы символов с собеседником лично или по другому
                доверенному каналу. Устройств в диалоге — {status.count}.
              </p>
              <code data-testid="security-code">{status.code}</code>
              {!status.verified && (
                <button
                  className="primary"
                  disabled={disabled || busy}
                  onClick={async () => {
                    setBusy(true);
                    setFailed(false);
                    try {
                      await confirm();
                      setOpen(false);
                    } catch {
                      setFailed(true);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Коды совпадают
                </button>
              )}
              {failed && (
                <p role="alert">
                  Не удалось подтвердить код. Обновите диалог и проверьте ещё
                  раз.
                </p>
              )}
            </>
          ) : (
            <p>
              Дождитесь регистрации ключей обоих участников. Незашифрованная
              отправка отключена.
            </p>
          )}
          <p>
            Шифрование относится к новым текстовым и голосовым сообщениям. Для
            восстановления истории сохраните ключи в разделе «Устройства» до
            выхода или истечения сеанса.
          </p>
        </div>
      )}
    </div>
  );
}

export function Recovery({
  security,
  restored,
  expiresAt,
}: {
  expiresAt: string;
  security: Security;
  restored: () => void;
}) {
  const [backup, setBackup] = useState<{ code: string; file: string }>();
  const [info, setInfo] = useState("");
  return (
    <section className="recovery">
      <h3>Ключи истории</h3>
      <p>
        Сеанс закончится {new Date(expiresAt).toLocaleString("ru")}. Сохраните
        файл ключей до выхода или окончания сеанса. Храните код отдельно от
        файла. Без копии можно потерять доступ к переписке.
      </p>
      <button
        className="link"
        onClick={() =>
          security
            .backup()
            .then(setBackup)
            .catch(() => setInfo("Ошибка создания копии"))
        }
      >
        Создать копию ключей
      </button>
      {backup && (
        <>
          <a
            download="aether-keys.jwe"
            href={
              "data:application/octet-stream," + encodeURIComponent(backup.file)
            }
          >
            Скачать файл ключей
          </a>
          <p>Код восстановления</p>
          <code data-testid="backup-code">{backup.code}</code>
          <button className="link" onClick={() => setBackup(undefined)}>
            Скрыть код
          </button>
        </>
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const data = new FormData(form);
          const file = data.get("archive");
          if (!(file instanceof File) || file.size > 64000)
            return setInfo("Недопустимый файл");
          try {
            await security.restore(
              await file.text(),
              String(data.get("recovery")),
            );
            form.reset();
            setInfo("Ключи восстановлены");
            restored();
          } catch {
            setInfo("Проверьте код, файл и аккаунт.");
          }
        }}
      >
        <input name="archive" type="file" aria-label="Файл ключей" required />
        <input
          name="recovery"
          type="password"
          autoComplete="off"
          placeholder="Код восстановления"
          required
        />
        <button className="link">Восстановить ключи</button>
      </form>
      <small role="status">{info}</small>
    </section>
  );
}
