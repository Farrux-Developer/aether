import type { Summary } from "@/lib/rtc/protocol";
import type { PublicDevice } from "./envelope";
export const GLOBAL = "00000000-0000-4000-8000-000000000000";
export interface User {
  id: string;
  username: string;
}
export interface Session extends User {
  sessionId: string;
  expiresAt: string;
}
export interface Device {
  id: string;
  device: string;
  lastSeen: string;
}
export interface Room {
  id: string;
  peer: string | null;
  name: string;
  latest: number;
  unread: number;
  delivered: number;
  seen: number;
  muted: boolean;
  blocked: boolean;
  unavailable: boolean;
}
export interface Message {
  version?: 1 | 2;
  voice?: string | null;
  author?: PublicDevice | null;

  seq: number;
  sender: string;
  username: string;
  body: string;
  clientId: string;
  time: string;
}
export interface Snapshot {
  keys: PublicDevice[];
  rooms: Room[];
  online: User[];
  messages: Message[];
  more: boolean;
  calls: Summary;
}
