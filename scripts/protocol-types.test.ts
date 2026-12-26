// Optional development-time static checks: tsc -p tsconfig.protocol.json.
// No TypeScript build or npm dependency is required by the web application.
import type { ClientMsg, GameView, GomokuPhase, RoomView, ServerMsg, Stroke } from "../web/js/protocol.generated.js";
import type { GameContext } from "../web/js/game-context.js";

const minimal: ClientMsg = { type: "create", game: "gomoku", name: "demo" };
const draw: ClientMsg = { type: "draw", stroke: { points: [[0, 1]], color: "#000", width: 2 } };
const phase: GomokuPhase = { won: { winner: "p1", line: [1,2,3,4] } };
declare const ctx: GameContext;
declare const msg: ServerMsg;
declare const game: GameView;
declare const room: RoomView;
ctx.send(minimal);
ctx.send(draw);
ctx.send({type:'fighter_input',input:{left:true,kick:true}});
ctx.send({type:'action',action:{type:'set_fighter_rules',secs:60}});
ctx.send({type:'action',action:{type:'select_fighter',style:'azure'}});
ctx.send({type:'action',action:{type:'set_fighter_mode',mode:'teams',team_pattern:0}});
ctx.send({type:'fighter_input',input:{dash:true,dodge:false}});
ctx.send({type:'action',action:{type:'set_fighter_arena',arena:'rooftop'}});
ctx.send({type:'start_party',games:['gomoku','fighter']});
ctx.send({type:'party_next'});
ctx.send({type:'end_party'});
// @ts-expect-error unknown arenas are rejected.
ctx.send({type:'action',action:{type:'set_fighter_arena',arena:'unknown'}});
// @ts-expect-error only the authoritative solo/teams modes are permitted.
ctx.send({type:'action',action:{type:'set_fighter_mode',mode:'coop',team_pattern:0}});
// @ts-expect-error only four original characters are valid.
ctx.send({type:'action',action:{type:'select_fighter',style:'unknown'}});
// @ts-expect-error fighter input is booleans, not position authority.
ctx.send({type:'fighter_input',input:{x:123}});
ctx.send({type:"login",nickname:"demo",pin:"48392175"});
ctx.send({type:"set_account_pin",token:"fixture",new_pin:"48392175",disable:false});
// @ts-expect-error disabling must be explicit, never inferred from missing new PIN.
ctx.send({type:"set_account_pin",token:"fixture",current_pin:"48392175"});

if (msg.type === "room_state") {
    const roomCode: string = msg.state.room;
    const ts: number = msg.state.now_ms;
    void roomCode; void ts;
}
if (game.kind === "gomoku") {
    const board: number[] = game.board;
    // @ts-expect-error Gomoku does not have a private undercover word.
    game.your_word;
    void board;
}
// @ts-expect-error ready requires a boolean.
ctx.send({type:"ready", ready:"yes"});
// @ts-expect-error missing required field.
ctx.send({type:"ready"});
// @ts-expect-error option typo, not part of the generated contract.
ctx.send({type:"create", game:"gomoku", name:"demo", wait_redy:true});
// @ts-expect-error DrawEvent is internally tagged/flattened, not nested.
ctx.send({type:"draw", event:{clear:true}});
// @ts-expect-error fixed coordinate pair.
const badStroke: Stroke = {points:[[0,1,2]],color:"#000",width:2};
// @ts-expect-error u64 is a JSON number in this application, not bigint.
const bad: bigint = room.now_ms;
// @ts-expect-error invalid enum value.
const badPhase: GomokuPhase = "won";
void phase; void badStroke; void bad; void badPhase;

// Controller contracts use the same generated DTOs as the socket transport.
import type { AppState, AccountApi, LobbyMessage, MessageOf } from "../web/js/controller-types.js";
import type { createRoomController } from "../web/js/room-controller.js";
import type { createLobbyController } from "../web/js/lobby-controller.js";
declare const appState: AppState;
declare const account: AccountApi;
declare const roomController: ReturnType<typeof createRoomController>;
declare const lobbyController: ReturnType<typeof createLobbyController>;
declare const loggedIn: MessageOf<'logged_in'>;
declare const snapshot: MessageOf<'room_state'>;
declare const list: LobbyMessage;
account.handleLoggedIn(loggedIn);
roomController.handleRoomState(snapshot);
lobbyController.handleMessage(list);
// @ts-expect-error a room snapshot is not a login response.
account.handleLoggedIn(snapshot);
// @ts-expect-error an account response must not be routed to room-state handling.
roomController.handleRoomState(loggedIn);
// @ts-expect-error lobby receives only public list response variants.
lobbyController.handleMessage(snapshot);
// @ts-expect-error even queued messages must match the generated wire shape.
appState.pending = {type:'ready',ready:'yes'};
// @ts-expect-error the room view exposes now_ms, not a camel-case approximation.
appState.view?.nowMs;
// @ts-expect-error PIN input must not be part of persisted account state.
appState.user?.pin;
