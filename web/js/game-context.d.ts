import type { ClientMsg, PlayerId, RoomView } from "./protocol.generated.js";

/** Runtime context handed to each vanilla-JS game module. */
export interface GameContext {
  send(message: ClientMsg): boolean;
  toast(text: string): void;
  serverNow(): number;
  me(): PlayerId;
  view(): RoomView | null;
  nameOf(id: PlayerId | null | undefined): string;
}
