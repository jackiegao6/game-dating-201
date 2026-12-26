// Shared frontend-only state and controller boundaries. Protocol DTOs are
// imported from Rust-generated declarations, never hand-copied.
import type { ClientMsg, GameKind, GameView, LeaderboardEntry, MatchRecord,
  PersonalMatchResult, PlayerArchiveProfile, PlayerId, RoomSummary, RoomView,
  ServerMsg, UserProfile } from './protocol.generated.js';
import type { GameContext } from './game-context.js';
import type { Connection } from './net.js';

export type MessageOf<K extends ServerMsg['type']> = Extract<ServerMsg, { type: K }>;
export type GameEvent = MessageOf<'draw' | 'tank_tick' | 'fighter_tick'>;
export type LobbyMessage = MessageOf<'room_list' | 'match_list' | 'leaderboard' | 'player_matches'>;
export type GameFilter = GameKind | '';
export interface RememberedUser extends Omit<UserProfile, 'pin_enabled'> {
  token: string;
  pinEnabled?: boolean;
}
export interface RoomSession {
  room: string;
  token: string;
  playerId: PlayerId;
  name: string;
}
export interface PendingAuth {
  name: string;
  run(user: RememberedUser): void;
  token: string | null;
  waitingPin: boolean;
}
export interface PlayerPanel {
  nickname: string;
  game: GameFilter;
  page: number;
  loading: boolean;
  error: string;
  matches: MatchRecord[] | null;
  profile: PlayerArchiveProfile | null;
  results: PersonalMatchResult[];
  hasMore: boolean;
  loadedGame: GameFilter | null;
  loadedPage: number | null;
}
export interface GamePerformance {
  running: boolean; paused: boolean; fps: number|null;
  framesHz: number|null; jitterMs: number|null;
  delayMs: number|null; localDelayMs: number|null; holdPct: number|null;
}
export interface GameController {
  update(game: GameView, room: RoomView): void;
  destroy(): void;
  onMessage?(msg: GameEvent): void;
  connectionChanged?(open: boolean): void;
  performance?(): GamePerformance;
}
export interface RoomShell {
  title: HTMLElement; code: HTMLElement; copy: HTMLButtonElement;
  badge: HTMLElement; points: HTMLElement; leave: HTMLButtonElement;
  stage: HTMLElement; players: HTMLElement; playerCount: HTMLElement; room: HTMLElement;
  playersHtml?: string;
  readyStrip: HTMLElement; readySummary: HTMLElement; readyHint: HTMLElement;
  readyToggle: HTMLButtonElement; readyRoster: HTMLElement;
  switchForm: HTMLFormElement; switchSelect: HTMLSelectElement; switchButton: HTMLButtonElement;
  switchHint: HTMLElement; switchKey: string;
  settingsButton: HTMLButtonElement; settingsDialog: HTMLDialogElement; settingsFeedback: HTMLElement;
  settingsAccess: HTMLElement; settingsGameName: HTMLElement; settingsGameFields: HTMLElement;
  gameSettingsKey: string; settingsGraceRow: HTMLElement; settingsGrace: HTMLSelectElement;
  settingsGraceHint: HTMLElement; graceKey: string; settingsPhase: string;
  manageRoom: HTMLElement; manageGate: HTMLInputElement;
  manageTransfer: HTMLSelectElement; manageTransferButton: HTMLButtonElement;
  manageRemove: HTMLSelectElement; manageRemoveButton: HTMLButtonElement; manageKey: string;
  log: HTMLElement; form: HTMLFormElement; input: HTMLInputElement; send: HTMLButtonElement;
  logKey: string;
}
export interface AppState {
  screen: 'home' | 'join' | 'room';
  code: string;
  view: RoomView | null;
  session: RoomSession | null;
  user: RememberedUser | null;
  matches: MatchRecord[] | null;
  leaderboard: LeaderboardEntry[] | null;
  playerPanel: PlayerPanel | null;
  pendingAuth: PendingAuth | null;
  pendingPinChange: string | null;
  status: string;
  clockOffset: number;
  pending: ClientMsg | null;
  pendingName: string;
  homeError: string;
  joinError: string;
  roomShell: RoomShell | null;
  game: GameController | null;
  gameKey: GameKind | null;
  roomList: RoomSummary[] | null;
  roomFilter: GameFilter;
  joinFrom: 'home' | 'join';
}
export interface CommonDeps {
  state: AppState;
  conn: Connection;
  sendOrQueue(msg: ClientMsg): void;
  render(): void;
}
export interface AccountApi {
  displayName(): string;
  userBarHtml(): string;
  bindUserBar(): void;
  adoptUser(user: UserProfile | null | undefined, token: string | null | undefined): void;
  syncUserPoints(points: number | null | undefined): void;
  clearStaleUser(): void;
  ensureLogin(name: string, run: (user: RememberedUser) => void): void;
  handleLoggedIn(msg: MessageOf<'logged_in'>): void;
  handlePinChanged(msg: MessageOf<'account_pin_changed'>): void;
  handleError(code: string, message: string): boolean;
  connectionChanged(status: string): void;
  clearPinChange(): void;
}
export interface AccountDeps extends CommonDeps {
  renderHome(): void; renderJoin(): void; failJoin(message: string): void; toast(text: string): void;
}
export interface LobbyDeps extends CommonDeps {
  app: HTMLElement; account: AccountApi; clearGame(): void;
  leaveToHomeLocal(message?: string): void; go(path: string, replace?: boolean): void;
}
export interface RoomDeps extends CommonDeps {
  app: HTMLElement; ctx: GameContext; account: AccountApi;
  go(path: string, replace?: boolean): void; toast(text: string): void; resetProfile(): void;
}
