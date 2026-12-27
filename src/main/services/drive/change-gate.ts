/**
 * Whoever asks for a change to a file may stop waiting for it, when the drive does not
 * answer. The thread that makes it asks here right before it begins, so that a change that
 * was reported as failed is not made later all the same. One that has begun cannot be
 * stopped: it may be finished when the drive is back, and the user is told so.
 */
const OPEN = 0
const BEGUN = 1
const GIVEN_UP = 2

export type ChangeGate = Int32Array

export const newChangeGate = (): ChangeGate => new Int32Array(new SharedArrayBuffer(4))

/** Before each new change that shares a gate; `isKnown`: whether its thread will `mayBegin`. */
export function reopenGate(gate: ChangeGate, isKnown: boolean): void {
  Atomics.store(gate, 0, isKnown ? OPEN : BEGUN)
}

/** For the thread that makes the change. False: it must not. */
export const mayBegin = (gate: ChangeGate): boolean =>
  Atomics.compareExchange(gate, 0, OPEN, BEGUN) !== GIVEN_UP

/** For whoever waits. True: it will certainly not be made. False: it may be, or was. */
export const giveUpChange = (gate: ChangeGate): boolean =>
  Atomics.compareExchange(gate, 0, OPEN, GIVEN_UP) !== BEGUN

export const isGivenUp = (gate: ChangeGate): boolean => Atomics.load(gate, 0) === GIVEN_UP

/** Of the task that this thread works on, see file-worker.ts. */
let current: ChangeGate | null = null

export function enterTask(gate: ChangeGate): void {
  current = gate
}

/** Called by a task of `drive-file-tasks.ts` right before it changes something. */
export function beginChange(): void {
  if (current !== null && !mayBegin(current)) {
    throw new Error('Nobody waits for this change any more')
  }
}
