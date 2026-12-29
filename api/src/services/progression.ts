/**
 * Per-exercise progression, shared by workout generation and log saving.
 *
 * A level is stored at currentLevels[programId][exerciseId]. Each logged set carries the
 * programId and exerciseId of the generated step it completes, so a saved log updates the
 * level that the next generated workout reads. Pure: no storage access.
 */

export type Difficulty = 'easy' | 'normal' | 'hard';

/** The fields of a program exercise that set its starting level. */
export interface LevelledExercise {
  id: string;
  type?: unknown;
  startLevel?: unknown;
  defaultSets?: unknown;
  defaultReps?: unknown;
}

export interface ProgressionProgram {
  exercises: readonly LevelledExercise[];
  progressionRules?: unknown;
}

interface SessionProgressionRules {
  consecutiveEasyThreshold: number;
  repsIncrement: number;
}

export interface ExerciseLevel {
  level: number;
  sets: number;
  /** Reps per set. A timed exercise without `durationSec` holds for this many seconds. */
  reps: number;
  /** Seconds held by a timed exercise. */
  durationSec?: number;
  /** Consecutive sessions rated easy since the last increase. */
  consecutiveEasy: number;
}

/** Longest id a logged set may carry. Program exercise ids have the same limit. */
export const MAX_ID_LENGTH = 100;
/** Most sets in one log. A session has a few dozen at most. */
export const MAX_LOGGED_SETS = 200;
/** Most programs that one log may name. Saving a log reads each one. */
export const MAX_LOGGED_PROGRAMS = 10;

// Legacy defaults match src/utils/progression.ts.
const EASY_SESSIONS_TO_PROGRESS = 2;
const REPS_INCREMENT = 2;
const HOLD_STEPS_SEC = [30, 45, 60, 90, 120];

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Checks the parts of a log body that progression reads. The ids and the timed flag of a
 * set are optional, so a log from a client that does not send them is still accepted.
 * The ids only select the caller's own levels: the user comes from sign-in.
 */
export function isWorkoutLogBody(input: unknown): input is Record<string, unknown> {
  if (!isRecord(input)) return false;
  const sets = input.exercises;
  if (sets === undefined) return true;
  if (!Array.isArray(sets) || sets.length > MAX_LOGGED_SETS) return false;
  const programs = new Set<string>();
  for (const set of sets) {
    if (!isRecord(set)) return false;
    if (!isOptionalId(set.exerciseId) || !isOptionalId(set.programId)) return false;
    if (set.timed !== undefined && typeof set.timed !== 'boolean') return false;
    if (typeof set.programId === 'string') programs.add(set.programId);
  }
  return programs.size <= MAX_LOGGED_PROGRAMS;
}

/** The programs named by sets that progression can attribute to an exercise. */
export function loggedProgramIds(sets: readonly unknown[]): string[] {
  return [...new Set(sets.filter(isAttributed).map(set => set.programId))];
}

/** The stored levels of one program, keyed by exercise id. */
export function levelsForProgram(currentLevels: unknown, programId: string): Record<string, unknown> {
  return ownRecord(currentLevels, programId) ?? {};
}

/**
 * The level an exercise is trained at: the stored level, with any missing or unusable
 * field taken from the program's defaults.
 */
export function resolveExerciseLevel(
  exercise: LevelledExercise,
  programLevels: Record<string, unknown>,
): ExerciseLevel {
  const resolved: ExerciseLevel = {
    level: positive(exercise.startLevel) ?? 1,
    sets: positive(exercise.defaultSets) ?? 2,
    reps: positive(exercise.defaultReps) ?? 5,
    consecutiveEasy: 0,
  };
  const stored = ownRecord(programLevels, exercise.id);
  if (!stored) return resolved;
  for (const key of ['level', 'sets', 'reps', 'durationSec'] as const) {
    const value = positive(stored[key]);
    if (value !== undefined) resolved[key] = value;
  }
  const easy = stored.consecutiveEasy;
  if (typeof easy === 'number' && Number.isInteger(easy) && easy >= 0) resolved.consecutiveEasy = easy;
  return resolved;
}

/** Seconds a timed exercise is held at this level. */
export function holdSeconds(level: ExerciseLevel): number {
  return level.durationSec ?? level.reps;
}

/** Easy sessions add reps at the configured threshold. Other ratings restart the count. */
export function progressedReps(
  currentReps: number,
  difficulty: Difficulty,
  consecutiveEasy: number,
  rules: SessionProgressionRules = defaultRules(),
): { reps: number; consecutiveEasy: number } {
  if (difficulty !== 'easy') return { reps: currentReps, consecutiveEasy: 0 };
  const easy = consecutiveEasy + 1;
  return easy >= rules.consecutiveEasyThreshold
    ? { reps: currentReps + rules.repsIncrement, consecutiveEasy: 0 }
    : { reps: currentReps, consecutiveEasy: easy };
}

/**
 * Easy sessions move a hold to the next step: 30, 45, 60, 90, 120 seconds.
 * A hold that is not on a step keeps its duration.
 */
export function progressedHold(
  currentSec: number,
  difficulty: Difficulty,
  consecutiveEasy: number,
  threshold = EASY_SESSIONS_TO_PROGRESS,
): { durationSec: number; consecutiveEasy: number } {
  if (difficulty !== 'easy') return { durationSec: currentSec, consecutiveEasy: 0 };
  const easy = consecutiveEasy + 1;
  if (easy < threshold) return { durationSec: currentSec, consecutiveEasy: easy };
  const step = HOLD_STEPS_SEC.indexOf(currentSec);
  const next = step >= 0 && step < HOLD_STEPS_SEC.length - 1 ? HOLD_STEPS_SEC[step + 1] : currentSec;
  return { durationSec: next, consecutiveEasy: 0 };
}

/**
 * Applies one logged session to the stored levels and returns the updated copy.
 *
 * Only a set that names an exercise of one of `programs` counts. All sets of an exercise
 * must be easy for the session to count as easy. Other entries are kept unchanged. This
 * includes the `default` entries that progression wrote, keyed by display name, before sets
 * carried ids. They are not moved to a program, because they were counted from a
 * placeholder level and not from the level that the athlete trained at.
 */
export function applySessionProgression(
  currentLevels: unknown,
  sets: readonly unknown[],
  programs: ReadonlyMap<string, ProgressionProgram>,
): Record<string, unknown> {
  const ratings = new Map<string, Map<string, unknown[]>>();
  for (const set of sets) {
    if (!isAttributed(set)) continue;
    const program = ratings.get(set.programId) ?? new Map<string, unknown[]>();
    const difficulties = program.get(set.exerciseId) ?? [];
    difficulties.push(set.difficulty);
    program.set(set.exerciseId, difficulties);
    ratings.set(set.programId, program);
  }

  const updated: Record<string, unknown> = isRecord(currentLevels) ? { ...currentLevels } : {};
  for (const [programId, exercises] of ratings) {
    const program = programs.get(programId);
    if (!program) continue;
    const rules = resolveProgressionRules(program.progressionRules);
    const programLevels = { ...levelsForProgram(updated, programId) };
    let changed = false;
    for (const [exerciseId, difficulties] of exercises) {
      const exercise = program.exercises.find(candidate => candidate.id === exerciseId);
      if (!exercise) continue;
      const current = resolveExerciseLevel(exercise, programLevels);
      const difficulty = sessionDifficulty(difficulties);
      const next = exercise.type === 'timed'
        ? { ...current, ...progressedHold(holdSeconds(current), difficulty, current.consecutiveEasy, rules.consecutiveEasyThreshold) }
        : { ...current, ...progressedReps(current.reps, difficulty, current.consecutiveEasy, rules) };
      setOwn(programLevels, exerciseId, next);
      changed = true;
    }
    if (changed) setOwn(updated, programId, programLevels);
  }
  return updated;
}

function defaultRules(): SessionProgressionRules {
  return { consecutiveEasyThreshold: EASY_SESSIONS_TO_PROGRESS, repsIncrement: REPS_INCREMENT };
}

function resolveProgressionRules(value: unknown): SessionProgressionRules {
  const defaults = defaultRules();
  if (!isRecord(value)) return defaults;
  return {
    consecutiveEasyThreshold: positiveSafeInteger(value.consecutiveEasyThreshold) ?? defaults.consecutiveEasyThreshold,
    repsIncrement: positiveSafeInteger(value.repsIncrement) ?? defaults.repsIncrement,
  };
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * The latest date each program exercise was logged, as programId -> exerciseId -> date.
 * A set without both ids was logged before sets carried them. It is ignored, because its
 * display name cannot be matched to one exercise of one program.
 */
export function lastDoneByExercise(logs: readonly unknown[]): Map<string, Map<string, string>> {
  const lastDone = new Map<string, Map<string, string>>();
  for (const log of logs) {
    if (!isRecord(log) || typeof log.date !== 'string' || !DATE_KEY.test(log.date)) continue;
    if (!Array.isArray(log.exercises)) continue;
    for (const set of log.exercises) {
      if (!isAttributed(set)) continue;
      const program = lastDone.get(set.programId) ?? new Map<string, string>();
      const previous = program.get(set.exerciseId);
      if (previous === undefined || log.date > previous) program.set(set.exerciseId, log.date);
      lastDone.set(set.programId, program);
    }
  }
  return lastDone;
}

function sessionDifficulty(ratings: readonly unknown[]): Difficulty {
  if (ratings.every(rating => rating === 'easy')) return 'easy';
  return ratings.some(rating => rating === 'hard') ? 'hard' : 'normal';
}

/** A logged set that names both the program and the exercise it belongs to. */
interface AttributedSet extends Record<string, unknown> {
  programId: string;
  exerciseId: string;
}

function isAttributed(set: unknown): set is AttributedSet {
  return isRecord(set) && isId(set.programId) && isId(set.exerciseId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && value.trim() === value;
}

function isOptionalId(value: unknown): boolean {
  return value === undefined || isId(value);
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function ownRecord(container: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(container) || !Object.hasOwn(container, key)) return undefined;
  const value = container[key];
  return isRecord(value) ? value : undefined;
}

// Defines instead of assigning, so that an id such as "__proto__" stays an ordinary key.
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
