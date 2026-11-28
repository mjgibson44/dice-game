/**
 * One player's turn as a pure state machine. Randomness is injected: callers
 * pass the rolled faces in, so the server (or practice mode) owns the RNG
 * and tests can script exact rolls.
 *
 *   ready ──roll──▶ choosing ──keep──▶ ready ──roll──▶ ...
 *     │                │                 │
 *     │                └─(nothing can be kept)─▶ crapped-out
 *     ├─(the roll scores exactly what's left to the target: the game is won)─▶ banked
 *     └────────────────bank (after at least one keep)──▶ banked
 *
 * A turn can start fresh (0 points, 5 dice) or carry on from the previous
 * player's banked turn ("live dice"); see game.ts.
 */

import { bestSelection, DICE_PER_TURN, scoreSelection, type Combo, type Face } from "./scoring.ts";

export type TurnPhase = "ready" | "choosing" | "crapped-out" | "banked";

/**
 * "over-target": the roll scores more than the player needs to reach the
 * target. Every scoring die in a roll counts, so they can't pick out fewer.
 */
export type CrapOutReason = "no-score" | "over-target";

export interface KeptGroup {
  faces: Face[];
  points: number;
  combos: Combo[];
}

export interface TurnLimits {
  /** Most points this turn may reach (target minus the player's score), or null for no cap. */
  maxTurnPoints: number | null;
  /** Fewest points this turn must reach before it can be banked (the 350 opening). */
  minBank: number;
}

export interface TurnState {
  phase: TurnPhase;
  /** Dice the player will throw on the next roll. */
  diceToRoll: number;
  /** The faces showing from the latest roll, or null before the first roll. */
  roll: Face[] | null;
  /** Dice set aside so far this turn, one group per roll. */
  kept: KeptGroup[];
  /** Points accumulated this turn, including any inherited points (lost on a crap-out). */
  turnPoints: number;
  /** Points picked up from the previous player's live dice. */
  inheritedPoints: number;
  /** How many times every die has scored and the player picked all five back up. */
  hotDiceCount: number;
  limits: TurnLimits;
  crapOutReason: CrapOutReason | null;
}

export type TurnResult = { ok: true; state: TurnState } | { ok: false; error: string };

export const NO_LIMITS: TurnLimits = { maxTurnPoints: null, minBank: 0 };

export interface StartTurnOptions {
  limits?: TurnLimits;
  /** Carry on from the previous player's banked turn. */
  carry?: { turnPoints: number; diceToRoll: number };
}

export function startTurn(options: StartTurnOptions = {}): TurnState {
  const carry = options.carry;
  return {
    phase: "ready",
    diceToRoll: carry?.diceToRoll ?? DICE_PER_TURN,
    roll: null,
    kept: [],
    turnPoints: carry?.turnPoints ?? 0,
    inheritedPoints: carry?.turnPoints ?? 0,
    hotDiceCount: 0,
    limits: options.limits ?? NO_LIMITS,
    crapOutReason: null,
  };
}

/** Random faces for `count` dice. */
export function rollDice(count: number, random: () => number = Math.random): Face[] {
  return Array.from({ length: count }, () => (Math.floor(random() * 6) + 1) as Face);
}

/** Points still allowed this turn before going over the target. */
export function pointsRoom(state: TurnState): number {
  const max = state.limits.maxTurnPoints;
  return max === null ? Infinity : max - state.turnPoints;
}

/** Everything the roll scores, counting every scoring die in it (0 if nothing scores). */
export function rollPoints(roll: readonly number[]): number {
  return bestSelection(roll)?.points ?? 0;
}

/**
 * Apply a roll. The turn ends with zero if nothing scores, or if the roll
 * scores more than the player needs to reach the target: every scoring die
 * counts, chosen or not, so a roll can't be trimmed down to fit (the "exact
 * roll" rule). A roll that scores exactly the room is a win: every scoring die
 * is set aside and the turn banks by itself. A roll that scores less is the
 * player's to pick from.
 */
export function applyRoll(state: TurnState, faces: readonly Face[]): TurnResult {
  if (state.phase !== "ready") return { ok: false, error: "You can't roll right now." };
  if (faces.length !== state.diceToRoll) {
    return { ok: false, error: `Expected ${state.diceToRoll} dice, got ${faces.length}.` };
  }
  const roll = [...faces];
  const points = rollPoints(roll);
  const reason: CrapOutReason | null = points === 0 ? "no-score" : points > pointsRoom(state) ? "over-target" : null;
  if (reason) {
    return { ok: true, state: { ...state, phase: "crapped-out", roll, turnPoints: 0, crapOutReason: reason } };
  }
  const choosing: TurnState = { ...state, phase: "choosing", roll };
  if (points === pointsRoom(state)) {
    const winning = bestAllowedSelection(choosing);
    const kept = winning ? keepDice(choosing, winning.indices) : null;
    if (kept?.ok && !bankBlocker(kept.state)) return bank(kept.state);
  }
  return { ok: true, state: choosing };
}

/**
 * Set aside the dice at `indices` of the current roll. All of them must score.
 * If that uses up every die, the player picks all five back up (hot dice).
 */
export function keepDice(state: TurnState, indices: readonly number[]): TurnResult {
  if (state.phase !== "choosing" || !state.roll) {
    return { ok: false, error: "There's no roll to keep dice from." };
  }
  const roll = state.roll;
  const unique = new Set(indices);
  if (unique.size !== indices.length || indices.some((i) => !Number.isInteger(i) || i < 0 || i >= roll.length)) {
    return { ok: false, error: "Invalid dice selection." };
  }
  const faces = indices.map((i) => roll[i]!);
  const scored = scoreSelection(faces);
  if (!scored) {
    return {
      ok: false,
      error: indices.length === 0 ? "Set aside at least one scoring die." : "Every die you set aside has to score.",
    };
  }
  // A roll that scores more than the room never reaches "choosing", so this only guards odd state.
  if (scored.points > pointsRoom(state)) {
    return { ok: false, error: "That would take you over the target." };
  }

  const remaining = state.diceToRoll - faces.length;
  const hotDice = remaining === 0;
  return {
    ok: true,
    state: {
      ...state,
      phase: "ready",
      diceToRoll: hotDice ? DICE_PER_TURN : remaining,
      kept: [...state.kept, { faces: [...faces].sort((a, b) => a - b), points: scored.points, combos: scored.combos }],
      turnPoints: state.turnPoints + scored.points,
      hotDiceCount: state.hotDiceCount + (hotDice ? 1 : 0),
    },
  };
}

/** The highest-scoring selection the player can set aside, or null if there's none. */
export function bestAllowedSelection(state: TurnState): { indices: number[]; points: number } | null {
  const roll = state.roll;
  if (state.phase !== "choosing" || !roll) return null;
  let best: { indices: number[]; points: number } | null = null;
  for (let mask = 1; mask < 1 << roll.length; mask++) {
    const indices = roll.map((_, i) => i).filter((i) => mask & (1 << i));
    const scored = scoreSelection(indices.map((i) => roll[i]!));
    if (!scored || scored.points > pointsRoom(state)) continue;
    if (!best || scored.points > best.points || (scored.points === best.points && indices.length > best.indices.length)) {
      best = { indices, points: scored.points };
    }
  }
  return best;
}

/** Why the turn can't be banked right now, or null if it can. */
export function bankBlocker(state: TurnState): string | null {
  if (state.phase !== "ready" || state.kept.length === 0) return "Set aside scoring dice before banking.";
  if (state.turnPoints < state.limits.minBank) {
    return `You need ${state.limits.minBank} points in one turn to get on the board.`;
  }
  return null;
}

/** End the turn and keep the points. */
export function bank(state: TurnState): TurnResult {
  const blocker = bankBlocker(state);
  if (blocker) return { ok: false, error: blocker };
  return { ok: true, state: { ...state, phase: "banked" } };
}

export function isTurnOver(state: TurnState): boolean {
  return state.phase === "banked" || state.phase === "crapped-out";
}
