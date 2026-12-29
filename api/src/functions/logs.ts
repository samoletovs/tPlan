import { app, HttpRequest, HttpResponseInit } from '@azure/functions';
import { getTable, getUserId } from '../db.js';
import { rememberWorkout } from '../memory/index.js';
import { buildDashboardTrends } from '../services/dashboard-trends.js';
import { readProgramSchedule } from '../services/program-schedule.js';
import { applySessionProgression, isWorkoutLogBody, loggedProgramIds, type ProgressionProgram } from '../services/progression.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const STREAK_GAP_TOLERANCE_DAYS = 1.5;

// POST /api/logs — save completed workout log + update progression
app.http('saveLogs', {
  methods: ['POST'],
  route: 'logs',
  handler: async (req: HttpRequest): Promise<HttpResponseInit> => {
    const userId = getUserId(req.headers);
    if (!userId) return { status: 401, jsonBody: { error: 'Unauthorized' } };

    let body: unknown;
    try { body = await req.json(); } catch {
      return { status: 400, jsonBody: { error: 'Invalid JSON body' } };
    }
    if (!isWorkoutLogBody(body)) return { status: 400, jsonBody: { error: 'Invalid workout log' } };
    const logId = `${body.date}-${Date.now()}`;

    const log = {
      ...body,
      id: logId,
      userId,
      timestamp: new Date().toISOString(),
    };

    // Save log
    const logsTable = getTable('tplanLogs');
    await logsTable.upsertEntity({
      partitionKey: userId,
      rowKey: logId,
      data: JSON.stringify(log),
    }, 'Replace');

    // Update user's current levels based on exercise difficulty
    await updateProgression(userId, Array.isArray(body.exercises) ? body.exercises : []);

    // Record what this session revealed about the user. Deliberately after the log is
    // safely stored: memory is an enhancement, and losing a workout to remember it
    // would be a bad trade.
    await rememberWorkout(userId, log);

    // Mark workout as completed
    if (body.workoutId) {
      const workoutTable = getTable('tplanWorkouts');
      try {
        const entity = await workoutTable.getEntity(userId, body.workoutId as string);
        const data = JSON.parse(entity.data as string || '{}');
        data.completed = true;
        await workoutTable.updateEntity({
          ...entity,
          data: JSON.stringify(data),
        } as any, 'Merge');
      } catch (err) {
        console.warn('Workout completion sync skipped:', { userId, workoutId: body.workoutId, error: err });
      }
    }

    return { status: 201, jsonBody: log };
  },
});

// GET /api/logs
app.http('getLogs', {
  methods: ['GET'],
  route: 'logs',
  handler: async (req: HttpRequest): Promise<HttpResponseInit> => {
    const userId = getUserId(req.headers);
    if (!userId) return { status: 401, jsonBody: { error: 'Unauthorized' } };

    const logs: any[] = [];
    const table = getTable('tplanLogs');
    for await (const entity of table.listEntities({
      queryOptions: { filter: `PartitionKey eq '${userId}'` },
    })) {
      logs.push(JSON.parse(entity.data as string || '{}'));
    }
    logs.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

    const parsedLimit = Number.parseInt(req.query.get('limit') || '50', 10);
    const parsedOffset = Number.parseInt(req.query.get('offset') || '0', 10);
    const limit = Number.isNaN(parsedLimit) ? 50 : Math.min(Math.max(parsedLimit, 1), 200);
    const offset = Number.isNaN(parsedOffset) ? 0 : Math.max(parsedOffset, 0);
    return { jsonBody: logs.slice(offset, offset + limit) };
  },
});

// GET /api/dashboard — aggregated stats from logs
app.http('getDashboard', {
  methods: ['GET'],
  route: 'dashboard',
  handler: async (req: HttpRequest): Promise<HttpResponseInit> => {
    const userId = getUserId(req.headers);
    if (!userId) return { status: 401, jsonBody: { error: 'Unauthorized' } };

    const table = getTable('tplanLogs');
    const logs: any[] = [];
    for await (const entity of table.listEntities({
      queryOptions: { filter: `PartitionKey eq '${userId}'` },
    })) {
      logs.push(JSON.parse(entity.data as string || '{}'));
    }
    logs.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

    if (logs.length === 0) {
      return {
        jsonBody: {
          totalWorkouts: 0, totalMinutes: 0, totalSets: 0, totalReps: 0,
          currentStreak: 0, maxStreak: 0, lastWeight: null,
          weightHistory: [], repsPerExercise: [], difficultyDistribution: [],
        },
      };
    }

    let totalMinutes = 0, totalSets = 0, totalReps = 0;
    let lastWeight: number | null = null;
    const weightHistory: any[] = [];

    for (const log of logs) {
      totalMinutes += log.durationMin || 0;
      const exercises = log.exercises || [];
      totalSets += exercises.length;
      totalReps += exercises.reduce((s: number, e: any) => s + (e.actual || 0), 0);
      if (log.bodyWeightKg && !lastWeight) lastWeight = log.bodyWeightKg;
      if (log.bodyWeightKg) weightHistory.push({ date: log.date, weight: log.bodyWeightKg });
    }

    // Streak
    const dates = [...new Set(logs.map(l => l.date))].sort((a, b) => b.localeCompare(a));
    let currentStreak = 0, maxStreak = 0, tempStreak = 1;
    const today = getLocalDateKey();
    const yesterday = getLocalDateKey(new Date(Date.now() - MS_PER_DAY));

    if (dates[0] === today || dates[0] === yesterday) {
      currentStreak = 1;
      for (let i = 1; i < dates.length; i++) {
        const diff = (new Date(dates[i - 1]).getTime() - new Date(dates[i]).getTime()) / MS_PER_DAY;
        if (diff <= STREAK_GAP_TOLERANCE_DAYS) currentStreak++;
        else break;
      }
    }

    for (let i = 1; i < dates.length; i++) {
      const diff = (new Date(dates[i - 1]).getTime() - new Date(dates[i]).getTime()) / MS_PER_DAY;
      if (diff <= STREAK_GAP_TOLERANCE_DAYS) { tempStreak++; maxStreak = Math.max(maxStreak, tempStreak); }
      else tempStreak = 1;
    }
    maxStreak = Math.max(maxStreak, currentStreak);

    // Reuses the logs loaded above: the trends add no storage query.
    const trends = buildDashboardTrends(logs);

    return {
      jsonBody: {
        totalWorkouts: logs.length,
        totalMinutes,
        totalSets,
        totalReps,
        currentStreak,
        maxStreak,
        lastWeight,
        weightHistory: weightHistory.slice(0, 20),
        repsPerExercise: trends.repsPerExercise,
        difficultyDistribution: trends.difficultyDistribution,
      },
    };
  },
});

/**
 * Progressive overload: applies the session's difficulty ratings to the user's levels.
 * Each program's easy-session threshold and rep increment govern its exercises;
 * timed holds use the same threshold and advance through their fixed duration steps.
 * A set counts only if it names an exercise of a program the user can open.
 */
async function updateProgression(userId: string, sets: readonly unknown[]) {
  const programIds = loggedProgramIds(sets);
  if (programIds.length === 0) return;

  try {
    const programs = await loadProgramExercises(userId, programIds);
    if (programs.size === 0) return;

    const userTable = getTable('tplanUsers');
    const userEntity = await userTable.getEntity(userId, 'profile');
    const currentLevels: unknown = JSON.parse(userEntity.currentLevels as string || '{}');

    await userTable.updateEntity({
      ...userEntity,
      currentLevels: JSON.stringify(applySessionProgression(currentLevels, sets, programs)),
    } as any, 'Merge');
  } catch (err) {
    console.warn('Progression update skipped:', { userId, error: err });
  }
}

/**
 * Exercises of each named program, found as workout generation finds them: a global
 * program first, then the user's own. Another user's program is never read. A damaged
 * program is skipped, because generation refuses it too.
 */
async function loadProgramExercises(
  userId: string,
  programIds: readonly string[],
): Promise<Map<string, ProgressionProgram>> {
  const table = getTable('tplanPrograms');
  const programs = new Map<string, ProgressionProgram>();
  for (const programId of programIds) {
    for (const partition of ['global', userId]) {
      let entity: Record<string, unknown>;
      try {
        entity = await table.getEntity(partition, programId);
      } catch {
        continue;
      }
      try {
        const exercises = readProgramSchedule(entity).exercises;
        let progressionRules: unknown;
        try {
          progressionRules = JSON.parse(String(entity.progressionRules ?? '{}'));
        } catch {
          progressionRules = undefined;
        }
        programs.set(programId, { exercises, progressionRules });
      } catch {
        // Damaged schedule: generation cannot run this program either.
      }
      break;
    }
  }
  return programs;
}

function getLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
