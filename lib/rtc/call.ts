import type { Security } from "@/app/messenger/security";
import { request, RequestError } from "@/app/messenger/client";
import type { Ring, Wire } from "./protocol";
import { decodeProtectedHeader } from "jose";

type Identity = Awaited<ReturnType<Security["callIdentity"]>>;
type Turn = {
  enabled: boolean;
  urls: string[];
  username: string;
  credential: string;
  ttl: number;
  relayOnly: boolean;
};
type Options = {
  id: string;
  room: string;
  video: boolean;
  incoming: boolean;
  camera: boolean;
  session: string;
  tab: string;
  security: Security;
  update: (view: CallView) => void;
  done: (reason: string) => void;
};
export type CallView = Pick<Ring, "id" | "room" | "video"> & {
  phase: "starting" | "ringing" | "connecting" | "active" | "recovering";
  local?: MediaStream;
  remote?: MediaStream;
  muted: boolean;
  hidden: boolean;
  verified: boolean;
  since?: number;
};
export function reason(e: unknown) {
  if (e instanceof RequestError) return e.message;
  if (e instanceof DOMException) {
    if (e.name === "NotAllowedError")
      return "Разрешите доступ к микрофону и камере в настройках сайта.";
    if (e.name === "NotFoundError" || e.name === "NotReadableError")
      return "Проверьте микрофон и камеру.";
  }
  return "Не удалось установить соединение";
}
const network = () =>
  (navigator as Navigator & { connection?: EventTarget }).connection;

export class CallManager {
  private pc?: RTCPeerConnection;
  private identity?: Identity;
  private peerKey?: string;
  private closed = false;
  private registered = false;
  private refreshAt = Infinity;
  private revision = 1;
  private applied = 0;
  private restart = false;
  private lastRestart = 0;
  private recoveryAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  private readonly ref;
  private view: CallView;
  constructor(private options: Options) {
    const { id, room, video, tab } = options;
    this.ref = { id, room, tab };
    this.view = {
      id,
      room,
      video,
      phase: "starting",
      muted: false,
      hidden: false,
      verified: false,
    };
  }
  private patch(data: Partial<CallView>) {
    if (this.closed) return;
    this.view = { ...this.view, ...data };
    this.options.update(this.view);
  }
  private alive() {
    if (this.closed) throw Error("Cancelled");
  }
  private send(action: string, fields: object = {}) {
    return request<Wire>(
      "rtc/call",
      { ...this.ref, action, ...fields },
      this.options.session,
    );
  }
  // A request can be committed even if the browser loses its HTTP response.
  // Retry the exact signed description, never create two offers for one revision.
  private async publish(action: string, fields: object = {}) {
    this.alive();
    this.registered = true;
    for (let i = 0; ; i++) {
      try {
        const reply = await this.send(action, fields);
        if (this.closed) this.endRemote();
        this.alive();
        return reply;
      } catch (e) {
        if (
          this.closed ||
          i >= 2 ||
          (e instanceof RequestError && e.status < 500)
        )
          throw e;
        await new Promise((resolve) => setTimeout(resolve, 600 * (i + 1)));
        this.alive();
      }
    }
  }
  private async configuration(): Promise<RTCConfiguration> {
    const turn = await request<Turn>(
      "rtc/turn",
      undefined,
      this.options.session,
    );
    this.alive();
    this.refreshAt = turn.enabled
      ? Date.now() + (turn.ttl - 90) * 1000
      : Infinity;
    if (!turn.enabled)
      return { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
    return {
      iceServers: [
        {
          urls: turn.urls,
          username: turn.username,
          credential: turn.credential,
        },
      ],
      iceTransportPolicy: turn.relayOnly ? "relay" : "all",
    };
  }
  private async connect() {
    const config = await this.configuration();
    this.alive();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: this.options.camera,
    });
    if (this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.patch({ local: stream });
    const pc = (this.pc = new RTCPeerConnection(config));
    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream);
      track.onended = () => this.finish("Устройство записи отключено", true);
    }
    const remote = new MediaStream();
    pc.ontrack = (e) => {
      if (!remote.getTrackById(e.track.id)) remote.addTrack(e.track);
      this.patch({ remote });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        this.patch({ since: this.view.since ?? Date.now() });
      } else if (["disconnected", "failed"].includes(pc.connectionState))
        this.recover();
    };
    pc.oniceconnectionstatechange = () => {
      if (["failed", "disconnected"].includes(pc.iceConnectionState))
        this.recover();
    };
    window.addEventListener("offline", this.recover);
    window.addEventListener("online", this.recover);
    network()?.addEventListener("change", this.recover);
  }
  private recover = () => {
    if (this.closed || !this.view.since) return;
    this.restart = true;
    this.recoveryAt ||= Date.now();
    this.patch({ phase: "recovering" });
  };
  private async describe(side: "offer" | "answer") {
    this.alive();
    const pc = this.pc!;
    const desc =
      side === "offer"
        ? await pc.createOffer({ iceRestart: this.revision > 1 })
        : await pc.createAnswer();
    await pc.setLocalDescription(desc);
    // Sign a complete SDP, including ICE candidates and the DTLS fingerprint.
    // This avoids per-candidate fan-out and races with late answers.
    // On an ICE restart Chromium briefly reports the previous gathering
    // state. Wait for candidates in this local description as well.
    const gathered = () =>
      pc.iceGatheringState === "complete" &&
      !!pc.localDescription?.sdp.includes("a=candidate:");
    if (!gathered())
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          pc.removeEventListener("icegatheringstatechange", check);
          pc.removeEventListener("icecandidate", check);
          resolve();
        };
        const check = () => {
          if (gathered()) done();
        };
        const timer = setTimeout(done, 4500);
        pc.addEventListener("icegatheringstatechange", check);
        pc.addEventListener("icecandidate", check);
        check();
      });
    this.alive();
    const sdp = pc.localDescription!.sdp;
    if (
      pc.getConfiguration().iceTransportPolicy === "relay" &&
      !sdp.includes(" typ relay")
    )
      throw new RequestError(503, "TURN недоступен. Проверьте подключение.");
    if (!sdp.includes("a=candidate:"))
      throw new RequestError(
        503,
        "Нет сетевого маршрута для звонка. Попробуйте другую сеть или настройте TURN.",
      );
    return this.identity!.sign(
      {
        id: this.ref.id,
        revision: this.revision,
        video: this.options.video,
        side,
      },
      sdp,
    );
  }
  private async verify(side: "offer" | "answer", token: string) {
    try {
      const sdp = await this.identity!.verify(
        {
          id: this.ref.id,
          revision: this.revision,
          video: this.options.video,
          side,
        },
        token,
      );
      const key = decodeProtectedHeader(token).kid;
      if (this.peerKey && this.peerKey !== key) throw Error("Device changed");
      this.peerKey = key;
      return { type: side, sdp };
    } catch {
      throw new RequestError(
        409,
        "Не удалось подтвердить устройство собеседника",
      );
    }
  }
  private async answer(offer: string, initial: boolean) {
    const remote = await this.verify("offer", offer);
    this.alive();
    if (initial) await this.connect();
    else this.pc!.setConfiguration(await this.configuration());
    this.alive();
    await this.pc!.setRemoteDescription(remote);
    const token = await this.describe("answer");
    await this.publish("answer", { token, revision: this.revision });
    this.applied = this.revision;
    this.restart = false;
  }
  async start() {
    this.patch({});
    this.deadline = setTimeout(
      () => this.finish("Время подключения истекло", true),
      45000,
    );
    try {
      const { security, room, incoming, video } = this.options;
      this.identity = await security.callIdentity(room);
      this.alive();
      this.patch({ verified: this.identity.verified });
      if (incoming) {
        const reply = await this.publish("accept");
        if (!reply.offer) throw new RequestError(409, "Вызов завершён");
        this.patch({ phase: "connecting" });
        await this.answer(reply.offer, true);
      } else {
        await this.connect();
        const token = await this.describe("offer");
        const result = await this.publish("start", { token, video });
        if (result.status === "busy") return this.close("Собеседник занят");
        this.patch({ phase: "ringing" });
      }
      this.alive();
      clearTimeout(this.deadline);
      this.deadline = setTimeout(
        () => this.finish("Время подключения истекло", true),
        incoming ? 42000 : 84000,
      );
      void this.poll();
    } catch (e) {
      this.finish(reason(e), true);
    }
  }
  private async negotiate(data: Wire) {
    const pc = this.pc!;
    if (data.status === "ringing") return;
    if (data.status === "connecting" && !this.recoveryAt)
      this.patch({ phase: "connecting" });
    if (this.options.incoming && data.offer && data.revision > this.applied) {
      this.revision = data.revision;
      this.lastRestart = Date.now();
      this.recoveryAt ||= Date.now();
      this.patch({ phase: "recovering" });
      await this.answer(data.offer, false);
    } else if (
      !this.options.incoming &&
      data.answer &&
      data.revision > this.applied
    ) {
      const answer = await this.verify("answer", data.answer);
      this.alive();
      await pc.setRemoteDescription(answer);
      this.applied = data.revision;
    }
    if (data.status !== "active") return;
    clearTimeout(this.deadline);
    if (
      !this.options.incoming &&
      (data.restart || this.restart) &&
      data.answer &&
      Date.now() - this.lastRestart > 5000
    ) {
      this.lastRestart = Date.now();
      this.recoveryAt ||= this.lastRestart;
      this.patch({ phase: "recovering" });
      pc.setConfiguration(await this.configuration());
      this.revision++;
      const token = await this.describe("offer");
      this.restart = false;
      await this.publish("offer", { revision: this.revision, token });
      return;
    }
    if (
      pc.connectionState === "connected" &&
      this.applied === this.revision &&
      !this.restart &&
      !data.restart
    ) {
      this.recoveryAt = 0;
      this.patch({ phase: "active" });
    } else if (
      this.recoveryAt &&
      Date.now() - this.lastRestart > 9000 &&
      pc.connectionState !== "connected"
    )
      this.restart = true;
  }
  private async poll() {
    if (this.closed) return;
    try {
      if (Date.now() >= this.refreshAt && !this.options.incoming)
        this.recover();
      if (this.recoveryAt && Date.now() - this.recoveryAt > 33000)
        return this.finish("Связь потеряна", true);
      if (!navigator.onLine) {
        this.recover();
        return;
      }
      const data = await this.send("tick", {
        revision: this.revision,
        connected: this.pc?.connectionState === "connected",
        restart: this.restart,
      });
      this.alive();
      if (!["ringing", "connecting", "active"].includes(data.status)) {
        const message =
          data.status === "declined"
            ? "Собеседник отклонил звонок"
            : data.status === "missed"
              ? "Нет ответа"
              : data.status === "failed"
                ? "Связь потеряна"
                : "Звонок завершён";
        return this.close(message);
      }
      await this.negotiate(data);
    } catch (e) {
      if (e instanceof RequestError && e.status < 500 && e.status !== 429)
        this.finish(reason(e), true);
      else if (
        (e instanceof RequestError && (e.status >= 500 || e.status === 429)) ||
        e instanceof TypeError ||
        (e instanceof DOMException && e.name === "TimeoutError")
      )
        this.recover();
      else this.finish(reason(e), true);
    } finally {
      if (!this.closed)
        this.timer = setTimeout(
          () => this.poll(),
          this.view.phase === "active" ? 2300 : 850,
        );
    }
  }
  mute() {
    const track = this.view.local?.getAudioTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      this.patch({ muted: !track.enabled });
    }
  }
  camera() {
    const track = this.view.local?.getVideoTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      this.patch({ hidden: !track.enabled });
    }
  }
  private endRemote(failed = false) {
    void this.send("finish", { failed }).catch(() => {});
  }
  finish(message = "", failed = false) {
    if (this.closed) return;
    if (this.registered) this.endRemote(failed);
    this.close(message);
  }
  private close(message: string) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    window.removeEventListener("offline", this.recover);
    window.removeEventListener("online", this.recover);
    network()?.removeEventListener("change", this.recover);
    for (const stream of [this.view.local, this.view.remote])
      for (const track of stream?.getTracks() ?? []) {
        track.onended = null;
        track.stop();
      }
    this.pc?.close();
    this.options.done(message);
  }
}
