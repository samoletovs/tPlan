import type { ExtractionResult, Program, ProgramExercise, ProgressionRules } from '../types';

// Review shows, and saving keeps, these values for any rule an extraction leaves out.
// They match the fallback createProgram applies in api/src/functions/program-management.ts.
export const DEFAULT_PROGRESSION_RULES: ProgressionRules = {
  repsIncrement: 2,
  consecutiveEasyThreshold: 2,
  levelUpAtMaxReps: true,
};

interface ReviewedProgramInput {
  program: ExtractionResult['program'];
  exercises: ProgramExercise[];
  progressionRules?: ProgressionRules;
}

export function prepareReviewedProgram(
  input: ReviewedProgramInput & { progressionRules: ProgressionRules },
): Omit<Program, 'id' | 'createdAt'>;
export function prepareReviewedProgram(input: ReviewedProgramInput): ExtractionResult['program'];
export function prepareReviewedProgram({
  program, exercises, progressionRules,
}: ReviewedProgramInput): ExtractionResult['program'] {
  const ids = new Set(exercises.map(exercise => exercise.id));
  const trainingDays = Object.fromEntries(
    Object.entries(program.trainingDays ?? {})
      .map(([id, day]) => [id, { ...day, exercises: day.exercises.filter(exercise => ids.has(exercise)) }] as const)
      .filter(([, day]) => day.exercises.length > 0),
  );
  const defaultSchedule = Object.fromEntries(
    Object.entries(program.defaultSchedule ?? {})
      .map(([day, slot]) => [day, slot && Object.hasOwn(trainingDays, slot) ? slot : null]),
  );
  return {
    ...program,
    // Reviewed values win; extracted settings the review does not edit (such as
    // maxExercisesPerSession, read by workout generation) are kept.
    ...(progressionRules ? { progressionRules: { ...program.progressionRules, ...progressionRules } } : {}),
    exercises: exercises.map(exercise => ({
      ...exercise,
      // Only prune slots for deleted days when this extraction actually has day mappings.
      slots: program.trainingDays && Object.keys(program.trainingDays).length
        ? exercise.slots.filter(slot => Object.hasOwn(trainingDays, slot))
        : exercise.slots,
    })),
    levels: program.levels.filter(level => ids.has(level.exerciseId)),
    trainingDays,
    defaultSchedule,
  };
}

export function isValidProgressionRules(rules: ProgressionRules): boolean {
  return Number.isSafeInteger(rules.repsIncrement)
    && rules.repsIncrement > 0
    && Number.isSafeInteger(rules.consecutiveEasyThreshold)
    && rules.consecutiveEasyThreshold > 0
    && typeof rules.levelUpAtMaxReps === 'boolean';
}
