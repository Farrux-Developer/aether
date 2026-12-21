import { useEffect, useState } from "react";
import { Download } from "lucide-react";

type Prompt = Event & { prompt: () => Promise<void> };
export function useInstall() {
  const [prompt, setPrompt] = useState<Prompt>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js?v=" + process.env.NEXT_PUBLIC_SHELL_VERSION, {
          updateViaCache: "none",
        })
        .then((reg) => {
          const worker = reg.installing;
          worker?.addEventListener("statechange", () => {
            if (worker.state === "redundant" && !reg.active) setFailed(true);
          });
        })
        .catch(() => setFailed(true));
    } else queueMicrotask(() => setFailed(true));
    function offer(e: Event) {
      e.preventDefault();
      setPrompt(e as Prompt);
    }
    const reset = () => setPrompt(undefined);
    window.addEventListener("beforeinstallprompt", offer);
    window.addEventListener("appinstalled", reset);
    return () => {
      window.removeEventListener("beforeinstallprompt", offer);
      window.removeEventListener("appinstalled", reset);
    };
  }, []);
  return (
    <>
      {prompt && (
        <button
          className="install"
          onClick={() => {
            void prompt.prompt();
            setPrompt(undefined);
          }}
        >
          <Download />
          Установить Aether
        </button>
      )}
      {failed && (
        <small role="alert">Запуск без сети недоступен в этом браузере.</small>
      )}
    </>
  );
}
