// @ts-check
import { createGomoku } from './games/gomoku.js';
import { createDrawGuess } from './games/draw_guess.js';
import { createTank } from './games/tank.js';
import { createUndercover } from './games/undercover.js';
import { createFighter } from './games/fighter.js';

/** @type {Record<import("./protocol.generated.js").GameKind, (stage:HTMLElement,ctx:import("./game-context.js").GameContext)=>import("./controller-types.js").GameController>} */
const factories = {
  gomoku: createGomoku,
  draw_guess: createDrawGuess,
  tank: createTank,
  undercover: createUndercover,
  fighter: createFighter,
};

/** @param {import("./protocol.generated.js").GameKind} kind @param {HTMLElement} stage @param {import("./game-context.js").GameContext} ctx */
export function createGame(kind, stage, ctx) {
  return factories[kind](stage, ctx);
}
