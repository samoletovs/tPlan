/**
 * Dashboard trends derived from workout logs the caller has already loaded.
 * Pure: no storage access, so the dashboard costs no extra query.
 */

/** Most recent training dates in the trend charts; the weight chart also shows 20 points. */
export const TREND_WINDOW_DATES = 20;

export interface ExerciseTrendPoint {
  date: string;
  exercise: string;
  /** Best set of the day: most repetitions, or longest hold in seconds for a timed exercise. */
  reps: number;
}

export interface DifficultyTrendPoint {
  date: string;
  easy: number;
  normal: number;
  hard: number;
}

export interface DashboardTrends {
  repsPerExercise: ExerciseTrendPoint[];
  difficultyDistribution: DifficultyTrendPoint[];
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Aggregates logged sets per training date, oldest first.
 *
 * Logs on the same date (morning and evening sessions) merge into one date. Each set
 * stays in its own exercise's series. A rep set records repetitions and a timed set
 * records seconds held, so the best set is comparable within that series. Rest days
 * produce no entry. A set without a usable value or rating is skipped for that series only.
 */
export function buildDashboardTrends(logs: readonly unknown[]): DashboardTrends {
  const bestSets = new Map<string, Map<string, number>>();
  const ratings = new Map<string, DifficultyTrendPoint>();

  for (const log of logs) {
    const date = dateKey(field(log, 'date'));
    const sets = field(log, 'exercises');
    if (!date || !Array.isArray(sets)) continue;

    for (const set of sets) {
      const exercise = exerciseLabel(set);
      const done = field(set, 'actual');
      if (exercise && typeof done === 'number' && Number.isFinite(done) && done >= 0) {
        const day = bestSets.get(date) ?? new Map<string, number>();
        const previous = day.get(exercise);
        day.set(exercise, previous === undefined ? done : Math.max(previous, done));
        bestSets.set(date, day);
      }

      const difficulty = field(set, 'difficulty');
      if (difficulty === 'easy' || difficulty === 'normal' || difficulty === 'hard') {
        const counts = ratings.get(date) ?? { date, easy: 0, normal: 0, hard: 0 };
        counts[difficulty] += 1;
        ratings.set(date, counts);
      }
    }
  }

  const recentDates = new Set(
    [...new Set([...bestSets.keys(), ...ratings.keys()])].sort(compareText).slice(-TREND_WINDOW_DATES),
  );

  const repsPerExercise = [...bestSets]
    .filter(([date]) => recentDates.has(date))
    .flatMap(([date, day]) => [...day].map(([exercise, reps]) => ({ date, exercise, reps })))
    .sort((a, b) => compareText(a.date, b.date) || compareText(a.exercise, b.exercise));

  const difficultyDistribution = [...ratings.values()]
    .filter((point) => recentDates.has(point.date))
    .sort((a, b) => compareText(a.date, b.date));

  return { repsPerExercise, difficultyDistribution };
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

function dateKey(value: unknown): string | null {
  return typeof value === 'string' && DATE_KEY.test(value) ? value : null;
}

function exerciseLabel(set: unknown): string | null {
  for (const key of ['name', 'exerciseId']) {
    const value = field(set, key);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

// Code-point order, so the result does not depend on the host's collation locale.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
