// @ts-check
import { GAME_CONFIG } from './game-config.generated.js';

export const GAME_CATALOG = GAME_CONFIG.games;
export const GAME_KINDS = GAME_CATALOG.map(g => g.kind);

/** @param {string|null|undefined} kind */
export const gameConfig = kind => GAME_CATALOG.find(g => g.kind === kind);
/** @param {string|null|undefined} kind */
export const gameTitle = kind => gameConfig(kind)?.title ?? '游戏';
/** @param {string|null|undefined} kind */
export const needsRuntimeCheck = kind => (gameConfig(kind)?.min_runtime_version ?? 0) > 0;
