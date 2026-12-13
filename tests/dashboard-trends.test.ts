import { describe, expect, it } from 'vitest';
import { TREND_WINDOW_DATES, buildDashboardTrends } from '../api/src/services/dashboard-trends';

function day(offset: number): string {
  return new Date(Date.UTC(2026, 9, 1 + offset)).toISOString().slice(0, 10);
}

describe('dashboard trends', () => {
  it('keeps only the most recent training dates, oldest first', () => {
    const newestFirst = Array.from({ length: TREND_WINDOW_DATES + 2 }, (_, offset) => ({
      date: day(offset),
      exercises: [{ name: 'Bridges', actual: 10 + offset, difficulty: 'normal' }],
    })).reverse();

    const { repsPerExercise, difficultyDistribution } = buildDashboardTrends(newestFirst);

    const recent = Array.from({ length: TREND_WINDOW_DATES }, (_, offset) => day(offset + 2));
    expect(repsPerExercise.map((point) => point.date)).toEqual(recent);
    expect(difficultyDistribution.map((point) => point.date)).toEqual(recent);
    expect(repsPerExercise[0]).toEqual({ date: day(2), exercise: 'Bridges', reps: 12 });
  });

  it('skips an unusable value or rating without dropping the rest of the log', () => {
    const { repsPerExercise, difficultyDistribution } = buildDashboardTrends([
      { exercises: [{ name: 'Bridges', actual: 30, difficulty: 'easy' }] },
      { date: 'yesterday', exercises: [{ name: 'Bridges', actual: 30, difficulty: 'easy' }] },
      { date: '2026-10-02', exercises: 'Bridges x30' },
      null,
      {
        date: '2026-10-03',
        exercises: [
          null,
          { name: ' ', exerciseId: 'leg-raises', actual: 8, difficulty: 'hard' },
          { name: 'Bridges', difficulty: 'normal' },
          { name: 'Bridges', actual: -1, difficulty: 'easy' },
          { name: 'Bridges', actual: 12 },
          { name: 'Bridges', actual: 14, difficulty: 'brutal' },
          { actual: 20, difficulty: 'easy' },
        ],
      },
    ]);

    expect(repsPerExercise).toEqual([
      { date: '2026-10-03', exercise: 'Bridges', reps: 14 },
      { date: '2026-10-03', exercise: 'leg-raises', reps: 8 },
    ]);
    expect(difficultyDistribution).toEqual([{ date: '2026-10-03', easy: 2, normal: 1, hard: 1 }]);
  });
});
