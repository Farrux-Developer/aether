import { Globe2, Orbit, X } from "lucide-react";
import { useEffect, useRef } from "react";

export const brand = (
  <div className="brand">
    <Orbit />
    Aether
  </div>
);

export function Avatar({
  name,
  global = false,
}: {
  name: string;
  global?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className="avatar"
      style={
        {
          "--tone": global
            ? 193
            : 215 + (((name.charCodeAt(0) || 0) * 31) % 110),
        } as React.CSSProperties
      }
    >
      {global ? <Globe2 /> : name[0]?.toUpperCase()}
    </span>
  );
}

export function Profile({ name }: { name: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        className="profile-button"
        title="Мой профиль"
        onClick={() => dialog.current?.showModal()}
      >
        <Avatar name={name} />
        <strong className="truncate">@{name}</strong>
      </button>
      <dialog className="devices profile" ref={dialog} aria-label="Мой профиль">
        <form method="dialog">
          <button title="Закрыть профиль">
            <X />
          </button>
        </form>
        <Avatar name={name} />
        <h2>@{name}</h2>
        <small>По этому имени вас можно найти в Aether</small>
      </dialog>
    </>
  );
}

export function Planet({ interactive = false }: { interactive?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const target = canvas.current;
    if (!target || !interactive) return;
    const media = matchMedia(
      "(prefers-reduced-motion: no-preference) and (pointer: fine) and (min-width: 841px)",
    );
    let dispose: (() => void) | undefined;
    let active = true;
    function update() {
      dispose?.();
      dispose = undefined;
      if (
        media.matches &&
        navigator.onLine &&
        navigator.hardwareConcurrency > 2
      ) {
        void import("./sphere")
          .then(({ lightSphere }) => {
            if (active && media.matches && target && !dispose)
              dispose = lightSphere(target);
          })
          .catch(() => {
            /* The CSS planet also works offline. */
          });
      }
    }
    update();
    media.addEventListener("change", update);
    return () => {
      active = false;
      media.removeEventListener("change", update);
      dispose?.();
    };
  }, [interactive]);
  return (
    <div className="planet" aria-hidden="true">
      <div className="orbit-line" />
      <div className="rings" />
      <div className="sphere">
        {interactive && <canvas width="512" height="512" ref={canvas} />}
      </div>
      <div className="rings front" />
      <i />
      <i />
    </div>
  );
}
