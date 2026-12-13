import type { Difficulty, ExerciseResult, ExerciseStep } from '../types';

/**
 * The logged set for a completed exercise step. It keeps the step's exercise and program
 * ids: the API stores progression and rest days under them, not under the display name.
 */
export function buildExerciseResult(
  step: ExerciseStep,
  done: { planned: number; actual: number; difficulty: Difficulty; notes: string },
): ExerciseResult {
  const result: ExerciseResult = {
    name: step.name,
    set: step.meta,
    planned: done.planned,
    actual: done.actual,
    difficulty: done.difficulty,
    notes: done.notes,
    timed: Boolean(step.timer),
  };
  if (step.exerciseId) result.exerciseId = step.exerciseId;
  if (step.programId) result.programId = step.programId;
  return result;
}
