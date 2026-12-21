import { type ReactNode, useState } from "react";
import { ArrowRight, LockKeyhole } from "lucide-react";
import type { Session } from "@/lib/chat/types";
import { request, RequestError } from "./client";
import { Planet, brand } from "./atmosphere";
const reason = (err: unknown) =>
  err instanceof RequestError
    ? err.message
    : "Нет соединения. Повторите попытку.";
export function SignIn({
  initial,
  onLogin,
  install,
}: {
  initial: string;
  onLogin: (s: Session) => Promise<void>;
  install: ReactNode;
}) {
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initial);
  return (
    <main className="center entry">
      <section className="sign-in">
        <div className="sky">
          {brand}
          <Planet interactive />
        </div>
        <div className="credentials">
          <h1>{register ? "Новый аккаунт" : "Вход в Aether"}</h1>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              setBusy(true);
              setError("");
              try {
                await onLogin(
                  await request<Session>("auth/session", {
                    action: register ? "register" : "login",
                    username: form.get("username"),
                    invite: register ? form.get("invite") : undefined,
                    password: form.get("password"),
                  }),
                );
              } catch (e) {
                setError(reason(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <label>
              Имя пользователя
              <input
                name="username"
                autoComplete="username"
                required
                pattern="[a-zA-Z0-9_]{3,32}"
                placeholder="username"
                maxLength={32}
                title="3–32 символа, латиница, цифры и _"
              />
            </label>
            {register && (
              <small>От 3 до 32 символов, латиница, цифры и _</small>
            )}
            <label>
              Пароль
              <input
                name="password"
                type="password"
                autoComplete={register ? "new-password" : "current-password"}
                minLength={12}
                maxLength={128}
                required
                placeholder="От 12 символов"
              />
            </label>
            {register && (
              <label>
                Код приглашения (если требуется)
                <input name="invite" maxLength={128} autoComplete="off" />
              </label>
            )}
            {error && <p role="alert">{error}</p>}
            <button className="primary" disabled={busy}>
              {busy ? "Подождите…" : register ? "Создать аккаунт" : "Войти"}
              <ArrowRight />
            </button>
          </form>
          <button
            className="link"
            disabled={busy}
            onClick={() => {
              setRegister(!register);
              setError("");
            }}
          >
            {register ? "Уже есть аккаунт? Войти" : "Зарегистрироваться"}
          </button>
          {install}
          <small className="privacy">
            История и черновики сохраняются в этом браузере до выхода из
            аккаунта.
          </small>
          <small className="note">
            <LockKeyhole />
            Личные сообщения · E2EE в тестовом режиме
          </small>
        </div>
      </section>
    </main>
  );
}
