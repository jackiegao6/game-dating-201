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
