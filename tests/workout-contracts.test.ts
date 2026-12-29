import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ExerciseStepCard from '../src/components/workout/ExerciseStepCard';
import TimedExerciseStep from '../src/components/workout/TimedExerciseStep';
import { WorkoutCoaching } from '../src/components/workout/CoachingText';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import en from '../src/i18n/en.json';
import ru from '../src/i18n/ru.json';
import lv from '../src/i18n/lv.json';
import es from '../src/i18n/es.json';
import { validateProgramSchedule } from '../api/src/services/program-schedule';
import { CC_PROGRAM } from '../api/src/data/cc-program';
import { DEFAULT_PROGRESSION_RULES, isValidProgressionRules, prepareReviewedProgram } from '../src/utils/programReview';
import { formatShortDate } from '../src/utils/format';
import type { ExerciseStep } from '../src/types';

interface Request {
  headers: { get(name: string): string | null };
  params: Record<string, string>;
  json(): Promise<unknown>;
}
interface Response { status?: number; jsonBody: unknown }
type Handler = (request: Request) => Promise<Response>;
type Row = Record<string, unknown>;

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object');
  return value as Row;
}
function request(body: unknown, params: Record<string, string> = {}): Request {
  return { json: async () => body, params, headers: { get: () => 'en' } };
}
function program() {
  return {
    name: 'Synthetic program', type: 'custom' as const, description: 'Synthetic.', source: 'synthetic.txt',
    exercises: [{
      id: 'demo', name: 'Demo', type: 'reps' as const, defaultSets: 1, defaultReps: 2,
      technique: 'Move steadily.', tempo: '2-1-2', restBetweenSets: 30, startLevel: 1,
      slots: ['day-a'],
    }],
    levels: [],
    progressionRules: {
      repsIncrement: 2,
      consecutiveEasyThreshold: 2,
      levelUpAtMaxReps: true,
    },
    trainingDays: { 'day-a': { exercises: ['demo'], label: 'A' } },
    defaultSchedule: { mon: 'day-a' },
  };
}

function harness({ configured = false, trackConcurrentReads = false, content = JSON.stringify({
  motivation: 'Ready when you are.', tips: ['', 'Move steadily.', ''],
  unsupportedAdjustment: false,
}), finishReason = 'stop', locale = 'en', responses = [] as string[], providerError = false,
deployment = 'synthetic', extractionDeployment = '',
handlers = ['program-management', 'programs', 'workouts'] } = {}) {
  const routes: Record<string, Handler> = {};
  const saved = new Map<string, Row>();
  const workouts: Row[] = [];
  const logRows: Row[] = [];
  const calls: Row[] = [];
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const signals: AbortSignal[] = [];
  let scheduled = true;
  let scheduleSlots: Row[] | null = null;
  let logs: Row[] = [];
  let currentLevels: Row = {};
  let activeProfileReads = 0;
  let maxProfileReads = 0;
  async function profileRead<T>(read: () => T): Promise<T> {
    activeProfileReads++;
    maxProfileReads = Math.max(maxProfileReads, activeProfileReads);
    if (trackConcurrentReads) await new Promise(resolve => setTimeout(resolve, 5));
    try { return read(); } finally { activeProfileReads--; }
  }
  const dependencies: Record<string, unknown> = {
    '@azure/functions': { app: { http: (name: string, options: { handler: Handler }) => {
      routes[name] = options.handler;
    } } },
    '../db.js': {
      getUserId: () => 'synthetic',
      getTable: (name: string) => {
        if (name === 'tplanPrograms') return {
          upsertEntity: async (row: Row) => { saved.set(String(row.rowKey), row); },
          getEntity: async (partition: string, id: string) => {
            const row = saved.get(id);
            if (!row || row.partitionKey !== partition) throw new Error('Not found');
            return row;
          },
          deleteEntity: async (partition: string, id: string) => {
            if (saved.get(id)?.partitionKey !== partition) throw new Error('Not found');
            saved.delete(id);
          },
          async *listEntities() { yield* saved.values(); },
        };
        if (name === 'tplanUsers') return {
          getEntity: () => profileRead(() => ({
            locale, currentLevels: JSON.stringify(currentLevels), preferences: '{}',
          })),
          updateEntity: async (row: Row) => { currentLevels = object(JSON.parse(String(row.currentLevels))); },
        };
        if (name === 'tplanSchedules') return { getEntity: () => profileRead(() => ({
          weeklySchedule: JSON.stringify({
            mon: scheduleSlots ?? (scheduled ? [{ programId: [...saved.keys()][0], slot: 'morning' }] : []),
          }),
          programs: '[]',
        })) };
        if (name === 'tplanLogs') return {
          async *listEntities() { for (const log of logs) yield { data: JSON.stringify(log) }; },
          upsertEntity: async (row: Row) => {
            logRows.push(row);
            logs.push(object(JSON.parse(String(row.data))));
          },
        };
        if (name === 'tplanWorkouts') return {
          upsertEntity: async (row: Row) => { workouts.push(row); },
          getEntity: async (partition: string, id: string) => {
            const row = workouts.findLast(item => item.partitionKey === partition && item.rowKey === id);
            if (!row) throw new Error('Not found');
            return row;
          },
          updateEntity: async () => {},
        };
        throw new Error(`Unmocked table: ${name}`);
      },
    },
    '../memory/index.js': {
      recallForPrompt: async () => ({ block: '' }),
      fenceUserText: (_label: string, text: string) => `[data]${text}[/data]`,
      rememberWorkout: async () => {},
    },
    '../services/pdf-parser.js': { parsePdf: () => { throw new Error('PDF not used in this test'); } },
  };
  const cache = new Map<string, Row>();
  function load(file: string): Row {
    const filename = path.resolve(file);
    if (cache.has(filename)) return cache.get(filename)!;
    const exports: Row = {};
    cache.set(filename, exports);
    const source = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInNewContext(source, {
      exports, console: { error() {}, warn() {} }, AbortSignal,
      process: { env: configured ? {
        AZURE_OPENAI_ENDPOINT: 'https://example.invalid', AZURE_OPENAI_KEY: 'synthetic',
        AZURE_OPENAI_DEPLOYMENT: deployment,
        ...(extractionDeployment ? { AZURE_OPENAI_EXTRACTION_DEPLOYMENT: extractionDeployment } : {}),
      } : {} },
      fetch: async (url: string, options: { body: string; headers: Record<string, string>; signal: AbortSignal }) => {
        requests.push({ url, headers: options.headers });
        calls.push(object(JSON.parse(options.body)));
        signals.push(options.signal);
        if (providerError) throw new Error('Synthetic provider outage');
        return { ok: true, json: async () => ({
          choices: [{ finish_reason: finishReason, message: { content: responses.shift() ?? content } }],
        }) };
      },
      require: (name: string) => {
        if (Object.hasOwn(dependencies, name)) return dependencies[name];
        if (name.startsWith('.')) return load(path.resolve(path.dirname(filename), name.replace(/\.js$/, '.ts')));
        throw new Error(`Unmocked external import: ${name}`);
      },
    }, { filename });
    return exports;
  }
  for (const name of handlers) {
    load(path.resolve('api', 'src', 'functions', `${name}.ts`));
  }
  return {
    routes, saved, workouts, logRows, calls, requests, signals,
    rest: () => { scheduled = false; },
    maxProfileReadConcurrency: () => maxProfileReads,
    setSchedule: (slots: Row[]) => { scheduleSlots = slots; },
    setLogs: (entries: Row[]) => { logs = entries; },
    setLevels: (levels: Row) => { currentLevels = levels; },
    levels: () => currentLevels,
    log: (body: unknown) => routes.saveLogs(request(body)),
    save: (value: unknown = program()) => routes.createProgram(request(value)),
    generate: (userNote = '', session: 'morning' | 'evening' = 'morning') => routes.generateWorkout(request({
      date: '2026-09-07', session, userNote,
    })),
  };
}

// Chart.js needs a canvas. Tests read each chart's data from the props of these stand-ins.
const LineChart = () => null;
const BarChart = () => null;

function renderPage({
  file, initialState, translate, api, language = 'en', dir = 'pages', props = {}, user = null,
}: {
  file: string; initialState: unknown[];
  translate: (key: string, options?: Record<string, unknown>) => string;
  api: Record<string, unknown>;
  language?: string;
  /** Folder under src/ that holds the component. */
  dir?: string;
  props?: Row;
  user?: Row | null;
}) {
  const state = [...initialState];
  let cursor = 0;
  const cache = new Map<string, Row>();
  const dependencies: Record<string, unknown> = {
    react: {
      useState: (initial: unknown) => {
        const index = cursor++;
        if (index >= state.length) state[index] = initial;
        return [state[index], (next: unknown) => {
          state[index] = typeof next === 'function' ? next(state[index]) : next;
        }];
      },
      useRef: () => ({ current: null }),
      useEffect() {},
      useCallback: (callback: unknown) => callback,
    },
    'react/jsx-runtime': jsxRuntime,
    'react-i18next': {
      useTranslation: () => ({ t: translate, i18n: { language, resolvedLanguage: language } }),
    },
    'react-router-dom': {
      Link: ({ to, children, ...props }: Row) => createElement('a', { href: to, ...props }, children as ReactNode),
      useNavigate: () => api.navigate ?? (() => {}),
      useParams: () => ({}),
    },
    'chart.js': { Chart: { register() {} } },
    'react-chartjs-2': { Line: LineChart, Bar: BarChart },
    '../services/api': api,
    '../context/AuthContext': { useAuth: () => ({ user }) },
  };
  function load(filename: string): Row {
    if (cache.has(filename)) return cache.get(filename)!;
    const exports: Row = {};
    cache.set(filename, exports);
    const source = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    vm.runInNewContext(source, {
      exports,
      require(name: string) {
        if (Object.hasOwn(dependencies, name)) return dependencies[name];
        if (name.startsWith('.')) {
          const modulePath = path.resolve(path.dirname(filename), name);
          const tsxPath = `${modulePath}.tsx`;
          return load(existsSync(tsxPath) ? tsxPath : `${modulePath}.ts`);
        }
        throw new Error(`Unmocked UI dependency: ${name}`);
      },
    }, { filename });
    return exports;
  }
  const page = load(path.resolve('src', dir, `${file}.tsx`)).default;
  if (typeof page !== 'function') throw new Error('Missing page component');
  return {
    tree: (): ReactNode => { cursor = 0; return page(props); },
    html(): string { return renderToStaticMarkup(this.tree()); },
  };
}

function buttons(node: ReactNode): ReactElement<Row>[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<Row>(node)) return [];
  const found = node.type === 'button' ? [node] : [];
  return [...found, ...buttons(node.props.children as ReactNode)];
}

function elements(node: ReactNode, type: unknown): ReactElement<Row>[] {
  if (Array.isArray(node)) return node.flatMap(child => elements(child, type));
  if (!isValidElement<Row>(node)) return [];
  const found = node.type === type ? [node] : [];
  return [...found, ...elements(node.props.children as ReactNode, type)];
}

function click(button: ReactElement<Row>) {
  if (typeof button.props.onClick !== 'function') throw new Error('Missing click handler');
  return button.props.onClick({ stopPropagation() {} });
}

type Rating = 'easy' | 'normal' | 'hard';

/** Completes an exercise step on the screen the workout page shows for it, rated `rating`. */
function completeSet(step: Row, rating: Rating): Row {
  // Like the workout page's StepRenderer: a step with a timer is a timed hold.
  const timed = Boolean(step.timer);
  let result: unknown;
  const screen = renderPage({
    dir: path.join('components', 'workout'),
    file: timed ? 'TimedExerciseStep' : 'ExerciseStepCard',
    // A finished hold: no seconds remaining, timer stopped, done.
    initialState: timed ? [0, false, true] : [],
    translate: key => key,
    api: {},
    props: { step, previousResults: [], onComplete: (logged: unknown) => { result = logged; } },
  });
  const press = (label: string) => {
    const button = buttons(screen.tree()).find(candidate => candidate.props.children === label);
    if (!button) throw new Error(`Missing button: ${label}`);
    click(button);
  };
  press(`workout.${rating}`);
  press('workout.completeSet');
  return object(result);
}

/** The log the workout page saves once every exercise step is completed and rated `rating`. */
async function logFromWorkoutScreen(workout: Row, rating: Rating): Promise<Row> {
  const results = (workout.steps as Row[])
    .filter(step => step.type === 'exercise')
    .map(step => completeSet(step, rating));
  let sent: unknown;
  const page = renderPage({
    file: 'WorkoutPage',
    // workout, loading, generating, current, results, resting, restSeconds, started, completed
    initialState: [workout, false, false, 0, results, false, 0, true, true],
    translate: key => key,
    api: { saveLog: async (log: unknown) => { sent = log; return log; } },
    user: { userId: 'synthetic' },
  });
  const summary = page.tree();
  if (!isValidElement<Row>(summary) || typeof summary.props.onSave !== 'function') {
    throw new Error('Missing workout summary');
  }
  await summary.props.onSave(null, '');
  return object(sent);
}

/** One completed set per exercise of a freshly generated workout, keyed by exercise id. */
async function setsFromWorkoutScreen(h: ReturnType<typeof harness>, rating: Rating = 'normal') {
  const response = await h.generate();
  expect(response.status).toBe(201);
  return new Map((object(response.jsonBody).steps as Row[])
    .filter(step => step.type === 'exercise')
    .map(step => [String(step.exerciseId), completeSet(step, rating)]));
}

describe('damaged program catalog UI', () => {
  it.each(['en', 'ru', 'lv', 'es'])('keeps healthy choices, repair status, and the existing delete flow in %s', async language => {
    const h = harness();
    await h.save();
    const healthy = [...h.saved.values()][0];
    const bad: Row = { ...healthy, rowKey: 'old-upload', name: 'Old upload' };
    delete bad.trainingDays;
    delete bad.defaultSchedule;
    h.saved.set('old-upload', bad);
    const response = await h.routes.getPrograms(request(null));
    expect(response.status ?? 200).toBe(200);
    const programs = response.jsonBody as Row[];
    const i18n = createInstance();
    await i18n.init({ lng: language, resources: {
      en: { translation: en }, ru: { translation: ru }, lv: { translation: lv }, es: { translation: es },
    } });
    const schedule = {
      weeklySchedule: { mon: [{ programId: 'old-upload', slot: 'morning' }], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
      programs: [],
    };
    const deleteProgram = vi.fn(async (id: string) => {
      const deleted = await h.routes.deleteProgram(request(null, { id }));
      expect(deleted.status).toBe(200);
    });
    const updateSchedule = vi.fn(async () => {});
    const api = { deleteProgram, getSchedule: async () => schedule, updateSchedule };
    const catalog = renderPage({
      file: 'Programs', initialState: [programs, schedule, false, null, null, null, null],
      translate: (key, options) => i18n.t(key, options), api,
    });
    expect(catalog.html()).toContain('Synthetic program');
    expect(catalog.html()).toContain('Old upload');
    expect(catalog.html()).toContain('role="status"');
    expect(catalog.html()).not.toContain('programs.repairRequired');
    const deletion = buttons(catalog.tree()).find(button => button.props.children === i18n.t('programs.delete'));
    expect(deletion).toBeDefined();
    click(deletion!);
    expect(deleteProgram).not.toHaveBeenCalled();
    const confirmation = buttons(catalog.tree()).find(button => button.props.children === i18n.t('programs.confirmDelete'));
    expect(confirmation).toBeDefined();
    click(confirmation!);
    await vi.waitFor(() => expect(updateSchedule).toHaveBeenCalledOnce());
    expect(deleteProgram).toHaveBeenCalledExactlyOnceWith('old-upload');
    expect(h.saved.has(String(healthy.rowKey))).toBe(true);
    expect(catalog.html()).not.toContain('Old upload');
    expect(catalog.html()).toContain('Synthetic program');
  });

  it('keeps healthy schedule toggles enabled, blocks damaged additions, and allows removing an existing damaged slot', async () => {
    const h = harness();
    await h.save();
    const healthy = [...h.saved.values()][0];
    const bad: Row = { ...healthy, rowKey: 'old-upload', name: 'Old upload' };
    delete bad.trainingDays;
    delete bad.defaultSchedule;
    h.saved.set('old-upload', bad);
    const response = await h.routes.getPrograms(request(null));
    expect(response.status ?? 200).toBe(200);
    const schedule = { weeklySchedule: {
      mon: [{ programId: 'old-upload', slot: 'morning' }], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [],
    }, programs: [] };
    const updateSchedule = vi.fn(async () => {});
    const page = renderPage({
      file: 'Schedule', initialState: [schedule, response.jsonBody, false, 'mon', false, null],
      translate: key => key, api: { updateSchedule },
    });
    expect(page.html()).toContain('Synthetic program');
    expect(page.html()).toContain('Old upload');
    expect(page.html()).toContain('role="status"');
    const all = buttons(page.tree());
    const healthyChoice = all.find(button => button.props['aria-label'] === 'Synthetic program morning')!;
    const invalidChoice = all.find(button => button.props['aria-label'] === 'Old upload evening')!;
    const existing = all.find(button => button.props['aria-label'] === 'Old upload morning')!;
    expect(healthyChoice.props.disabled).toBe(false);
    expect(invalidChoice.props.disabled).toBe(true);
    expect(existing.props.disabled).toBe(false);
    await click(invalidChoice);
    expect(updateSchedule).not.toHaveBeenCalled();
    await click(existing);
    expect(updateSchedule).toHaveBeenCalledWith(expect.objectContaining({
      weeklySchedule: expect.objectContaining({ mon: [] }),
    }));
    await click(buttons(page.tree()).find(button => button.props['aria-label'] === 'Synthetic program morning')!);
    expect(updateSchedule).toHaveBeenLastCalledWith(expect.objectContaining({
      weeklySchedule: expect.objectContaining({ mon: [{ programId: healthy.rowKey, slot: 'morning' }] }),
    }));
  });
});

describe('saved extraction contract', () => {
  it('preserves schedule and intended exercise through save, both reads, and generation', async () => {
    const h = harness({ configured: true, responses: [
      JSON.stringify(program()),
      JSON.stringify(program()),
    ] });
    const extracted = await h.routes.extractProgram(request({
      text: 'Synthetic methodology describing the Demo exercise and its day-a schedule.',
      fileName: 'synthetic.txt',
    }));
    expect(extracted.status ?? 200).toBe(200);
    const saved = await h.save(object(extracted.jsonBody).program);
    expect(saved.status).toBe(201);
    expect(object(saved.jsonBody).trainingDays).toEqual(program().trainingDays);
    const id = String(object(saved.jsonBody).id);
    const single = await h.routes.getProgram(request(null, { id }));
    const list = await h.routes.getPrograms(request(null));
    expect(object(single.jsonBody).defaultSchedule).toEqual(program().defaultSchedule);
    expect((list.jsonBody as Row[])[0].trainingDays).toEqual(program().trainingDays);
    const workout = await h.generate();
    expect(workout.status).toBe(201);
    const steps = object(workout.jsonBody).steps as Row[];
    expect(steps.filter(step => step.type === 'exercise').map(step => step.exerciseId)).toEqual(['demo']);
  });

  it.each([
    { defaultSchedule: { mon: 'missing' } },
    { trainingDays: { 'day-a': { label: 'A', exercises: ['missing'] } } },
    { trainingDays: [] },
    { defaultSchedule: { someday: 'day-a' } },
    { exercises: [{ ...program().exercises[0], slots: ['missing'] }] },
    { exercises: [program().exercises[0], program().exercises[0]] },
  ])('rejects inconsistent scheduling instead of saving it: %j', async overrides => {
    const h = harness();
    expect((await h.save({ ...program(), ...overrides })).status).toBe(400);
    expect(h.saved.size).toBe(0);
  });

  it('keeps a legacy program without day mappings or exercise restrictions usable', async () => {
    const h = harness();
    await h.save({ name: 'Legacy', exercises: [{ ...program().exercises[0], slots: [] }] });
    expect((await h.generate()).status).toBe(201);
  });

  it('rejects an inconsistent model-extracted schedule before review', async () => {
    const h = harness({ configured: true, responses: [
      JSON.stringify(program()),
      JSON.stringify({ ...program(), defaultSchedule: { mon: 'missing' } }),
    ] });
    const response = await h.routes.extractProgram(request({
      text: 'Synthetic methodology describing the Demo exercise.',
      fileName: 'synthetic.txt',
    }));
    expect(response.status).toBe(502);
    expect(h.saved.size).toBe(0);
  });

  it('preserves the existing built-in program schedule', () => {
    const schedule = validateProgramSchedule(CC_PROGRAM);
    expect(schedule.trainingDays).toEqual(CC_PROGRAM.trainingDays);
    expect(schedule.defaultSchedule).toEqual(CC_PROGRAM.defaultSchedule);
    expect(schedule.exercises).toEqual(CC_PROGRAM.exercises);
  });

  it('keeps explicit exercise removals in the review UI saveable without dangling mappings', async () => {
    const original = program();
    const extra = { ...original.exercises[0], id: 'extra', slots: ['day-b'] };
    const draft = {
      ...original, exercises: [...original.exercises, extra],
      trainingDays: { ...original.trainingDays, 'day-b': { label: 'B', exercises: ['extra'] } },
      defaultSchedule: { ...original.defaultSchedule, tue: 'day-b' },
    };
    const reviewed = prepareReviewedProgram({ program: draft, exercises: original.exercises });
    expect(reviewed.trainingDays).toEqual(original.trainingDays);
    expect(reviewed.defaultSchedule).toEqual({ mon: 'day-a', tue: null });
    expect((await harness().save(reviewed)).status).toBe(201);
  });

  it('preserves reviewed progression rules and rejects invalid numeric values', () => {
    const progressionRules = {
      repsIncrement: 3,
      consecutiveEasyThreshold: 4,
      levelUpAtMaxReps: false,
    };
    const original = program();
    const reviewed = prepareReviewedProgram({
      program: original,
      exercises: original.exercises,
      progressionRules,
    });

    expect(reviewed.progressionRules).toEqual(progressionRules);
    expect(isValidProgressionRules(progressionRules)).toBe(true);
    expect(isValidProgressionRules({ ...progressionRules, repsIncrement: 0 })).toBe(false);
    expect(isValidProgressionRules({ ...progressionRules, consecutiveEasyThreshold: -1 })).toBe(false);
    expect(isValidProgressionRules({ ...progressionRules, repsIncrement: 1.5 })).toBe(false);
    expect(isValidProgressionRules({ ...progressionRules, consecutiveEasyThreshold: Number.NaN })).toBe(false);
  });

  it('lets athletes set and save rules when extraction omitted them', async () => {
    const { progressionRules: _rules, ...legacy } = program();
    const reviewed = prepareReviewedProgram({
      program: legacy,
      exercises: legacy.exercises,
    });

    expect(Object.hasOwn(reviewed, 'progressionRules')).toBe(false);

    const h = harness();
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: {
      en: { translation: en },
    } });
    const createProgram = vi.fn(async (value: unknown) => h.save(value));
    const review = renderPage({
      file: 'UploadProgram',
      initialState: [
        'review', null, 'legacy.txt', legacy, 90, [], legacy.name,
        legacy.description, legacy.type, legacy.exercises,
        { repsIncrement: '2', consecutiveEasyThreshold: '2', levelUpAtMaxReps: true }, null,
      ],
      translate: (key, options) => i18n.t(key, options),
      api: { createProgram, extractProgramFromText: vi.fn(), navigate: vi.fn() },
    });

    const increment = elements(review.tree(), 'input')
      .find(input => input.props['aria-label'] === i18n.t('upload.repsIncrement'));
    const threshold = elements(review.tree(), 'input')
      .find(input => input.props['aria-label'] === i18n.t('upload.consecutiveEasyThreshold'));
    const levelUp = buttons(review.tree())
      .find(button => button.props['aria-label'] === i18n.t('upload.levelUpAtMaxReps'));
    expect(increment).toBeDefined();
    expect(threshold).toBeDefined();
    expect(levelUp).toBeDefined();
    increment!.props.onChange({ target: { value: '5' } });
    threshold!.props.onChange({ target: { value: '3' } });
    click(levelUp!);

    await click(buttons(review.tree())
      .find(button => button.props.children === i18n.t('upload.saveProgram'))!);

    expect(createProgram).toHaveBeenCalledOnce();
    expect(createProgram.mock.calls[0][0]).toMatchObject({
      progressionRules: {
        repsIncrement: 5,
        consecutiveEasyThreshold: 3,
        levelUpAtMaxReps: false,
      },
    });
    expect([...h.saved.values()]).toHaveLength(1);
    expect(JSON.parse(String([...h.saved.values()][0].progressionRules))).toEqual({
      repsIncrement: 5,
      consecutiveEasyThreshold: 3,
      levelUpAtMaxReps: false,
    });
  });

  it('saves edited progression rules from review through the create-program payload', async () => {
    const h = harness();
    const original = program();
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: {
      en: { translation: en },
    } });
    const createProgram = vi.fn(async (value: unknown) => h.save(value));
    const review = renderPage({
      file: 'UploadProgram',
      initialState: [
        'review', null, 'methodology.txt', original, 90, [], original.name,
        original.description, original.type, original.exercises,
        { repsIncrement: '2', consecutiveEasyThreshold: '2', levelUpAtMaxReps: true }, null,
      ],
      translate: (key, options) => i18n.t(key, options),
      api: { createProgram, extractProgramFromText: vi.fn(), navigate: vi.fn() },
    });

    const increment = elements(review.tree(), 'input')
      .find(input => input.props['aria-label'] === i18n.t('upload.repsIncrement'));
    const threshold = elements(review.tree(), 'input')
      .find(input => input.props['aria-label'] === i18n.t('upload.consecutiveEasyThreshold'));
    const levelUp = buttons(review.tree())
      .find(button => button.props['aria-label'] === i18n.t('upload.levelUpAtMaxReps'));
    expect(increment).toBeDefined();
    expect(threshold).toBeDefined();
    expect(levelUp).toBeDefined();

    increment!.props.onChange({ target: { value: '3' } });
    threshold!.props.onChange({ target: { value: '4' } });
    click(levelUp!);
    const save = buttons(review.tree())
      .find(button => button.props.children === i18n.t('upload.saveProgram'));
    await click(save!);

    expect(createProgram).toHaveBeenCalledOnce();
    expect(createProgram.mock.calls[0][0]).toMatchObject({
      progressionRules: {
        repsIncrement: 3,
        consecutiveEasyThreshold: 4,
        levelUpAtMaxReps: false,
      },
    });
    expect(JSON.parse(String([...h.saved.values()][0].progressionRules))).toEqual({
      repsIncrement: 3,
      consecutiveEasyThreshold: 4,
      levelUpAtMaxReps: false,
    });
  });

  it.each([
    ['empty', ''],
    ['zero', '0'],
    ['negative', '-1'],
    ['decimal', '1.5'],
  ])('shows validation and blocks saving a %s progression value', async (_label, invalidValue) => {
    const original = program();
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: {
      en: { translation: en },
    } });
    const createProgram = vi.fn();
    const review = renderPage({
      file: 'UploadProgram',
      initialState: [
        'review', null, 'methodology.txt', original, 90, [], original.name,
        original.description, original.type, original.exercises,
        { repsIncrement: '2', consecutiveEasyThreshold: '2', levelUpAtMaxReps: true }, null,
      ],
      translate: (key, options) => i18n.t(key, options),
      api: { createProgram, extractProgramFromText: vi.fn(), navigate: vi.fn() },
    });
    const input = elements(review.tree(), 'input')
      .find(element => element.props['aria-label'] === i18n.t('upload.repsIncrement'));
    input!.props.onChange({ target: { value: invalidValue } });

    const tree = review.tree();
    const save = buttons(tree).find(button => button.props.children === i18n.t('upload.saveProgram'));
    expect(review.html()).toContain(i18n.t('upload.invalidProgressionRules'));
    expect(save?.props.disabled).toBe(true);
    await click(save!);
    expect(createProgram).not.toHaveBeenCalled();
  });

  async function reviewUpload(extracted: Row) {
    const h = harness();
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: {
      en: { translation: en },
    } });
    const createProgram = vi.fn(async (value: unknown) => h.save(value));
    const page = renderPage({
      file: 'UploadProgram',
      initialState: [],
      translate: (key, options) => i18n.t(key, options),
      api: {
        createProgram,
        extractProgramFromText: vi.fn(async () => ({ program: extracted, confidence: 90, warnings: [] })),
        navigate: vi.fn(),
      },
    });
    const upload = elements(page.tree(), 'input').find(input => input.props.type === 'file');
    await (upload!.props.onChange as (event: unknown) => Promise<void>)({ target: { files: [{
      name: 'methodology.txt', size: 200, text: async () => 'Synthetic methodology. '.repeat(10),
    }] } });
    const controls = () => {
      const tree = page.tree();
      return {
        increment: elements(tree, 'input')
          .find(input => input.props['aria-label'] === i18n.t('upload.repsIncrement'))!,
        threshold: elements(tree, 'input')
          .find(input => input.props['aria-label'] === i18n.t('upload.consecutiveEasyThreshold'))!,
        levelUp: buttons(tree)
          .find(button => button.props['aria-label'] === i18n.t('upload.levelUpAtMaxReps'))!,
        save: buttons(tree)
          .find(button => button.props.children === i18n.t('upload.saveProgram'))!,
      };
    };
    return { h, i18n, page, controls, createProgram };
  }

  it('enters review with the shared defaults when the extraction omitted progression rules', async () => {
    const { progressionRules: _rules, ...legacy } = program();
    const { h, i18n, page, controls, createProgram } = await reviewUpload(legacy);

    const { increment, threshold, levelUp, save } = controls();
    expect(increment.props.value).toBe(String(DEFAULT_PROGRESSION_RULES.repsIncrement));
    expect(threshold.props.value).toBe(String(DEFAULT_PROGRESSION_RULES.consecutiveEasyThreshold));
    expect(levelUp.props['aria-checked']).toBe(DEFAULT_PROGRESSION_RULES.levelUpAtMaxReps);
    expect(page.html()).toContain(i18n.t('upload.progressionDefaults'));
    expect(page.html()).toContain(i18n.t('upload.levelUpEnabledDesc'));

    await click(save);
    expect(createProgram.mock.calls[0][0]).toMatchObject({ progressionRules: DEFAULT_PROGRESSION_RULES });

    // The API applies the same fallback to a program saved without rules.
    const direct = harness();
    await direct.save(legacy);
    expect(JSON.parse(String([...direct.saved.values()][0].progressionRules))).toEqual(DEFAULT_PROGRESSION_RULES);
    expect(JSON.parse(String([...h.saved.values()][0].progressionRules))).toEqual(DEFAULT_PROGRESSION_RULES);
  });

  it('enters review with extracted rules, describes level-up, and keeps settings the review does not edit', async () => {
    const extracted = {
      ...program(),
      progressionRules: {
        repsIncrement: 5, consecutiveEasyThreshold: 3, levelUpAtMaxReps: false, maxExercisesPerSession: 6,
      },
    };
    const { h, i18n, page, controls, createProgram } = await reviewUpload(extracted);

    expect(controls().increment.props.value).toBe('5');
    expect(controls().threshold.props.value).toBe('3');
    expect(controls().levelUp.props['aria-checked']).toBe(false);
    expect(page.html()).not.toContain(i18n.t('upload.progressionDefaults'));
    expect(page.html()).toContain(i18n.t('upload.levelUpDisabledDesc'));

    click(controls().levelUp);
    expect(page.html()).toContain(i18n.t('upload.levelUpEnabledDesc'));
    expect(page.html()).not.toContain(i18n.t('upload.levelUpDisabledDesc'));
    controls().increment.props.onChange({ target: { value: '4' } });

    await click(controls().save);
    const expected = {
      repsIncrement: 4, consecutiveEasyThreshold: 3, levelUpAtMaxReps: true, maxExercisesPerSession: 6,
    };
    expect(createProgram.mock.calls[0][0]).toMatchObject({ progressionRules: expected });
    expect(JSON.parse(String([...h.saved.values()][0].progressionRules))).toEqual(expected);
  });

  it('renders the level-up toggle as a non-submitting switch', async () => {
    const { controls } = await reviewUpload(program());
    expect(controls().levelUp.props).toMatchObject({ type: 'button', role: 'switch' });
  });

  it('rejects an empty generated session even for a valid legacy slot restriction', async () => {
    const h = harness();
    await h.save({ name: 'Legacy', exercises: [{ ...program().exercises[0], slots: ['evening'] }] });
    const response = await h.generate();
    expect(response.status).toBe(422);
    expect(object(response.jsonBody).code).toBe('empty_session');
    expect(h.workouts).toHaveLength(0);
  });

  it('does not return a corrupt stored mapping from either read endpoint', async () => {
    const h = harness();
    await h.save();
    const row = [...h.saved.values()][0];
    row.defaultSchedule = JSON.stringify({ mon: 'missing' });
    expect((await h.routes.getProgram(request(null, { id: String(row.rowKey) }))).status).toBe(422);
    const catalog = await h.routes.getPrograms(request(null));
    expect(catalog.status ?? 200).toBe(200);
    expect((catalog.jsonBody as Row[])[0].availability).toBe('repair_required');
  });

  it.each([false, true])('isolates an old-format upload from a healthy catalog entry (bad first=%s)', async badFirst => {
    const h = harness();
    await h.save();
    const healthy = [...h.saved.values()][0];
    const bad: Row = { ...healthy, rowKey: 'old-upload', name: 'Old upload' };
    delete bad.trainingDays;
    delete bad.defaultSchedule;
    h.saved.clear();
    const rows = badFirst ? [bad, healthy] : [healthy, bad];
    rows.forEach(row => h.saved.set(String(row.rowKey), row));
    const catalog = await h.routes.getPrograms(request(null));
    expect(catalog.status ?? 200).toBe(200);
    const programs = catalog.jsonBody as Row[];
    expect(programs).toHaveLength(2);
    expect(programs.find(item => item.id === healthy.rowKey)?.trainingDays).toEqual(program().trainingDays);
    expect(programs.find(item => item.id === 'old-upload')).toMatchObject({
      id: 'old-upload', name: 'Old upload', availability: 'repair_required', exercises: [],
    });
    expect(h.saved.get('old-upload')).toEqual(bad);
    expect((await h.routes.getProgram(request(null, { id: String(healthy.rowKey) }))).status ?? 200).toBe(200);
    expect((await h.routes.getProgram(request(null, { id: 'old-upload' }))).status).toBe(422);
    const deleted = await h.routes.deleteProgram(request(null, { id: 'old-upload' }));
    expect(deleted.status).toBe(200);
    expect(h.saved.has('old-upload')).toBe(false);
    expect(h.saved.has(String(healthy.rowKey))).toBe(true);
    expect((await h.generate()).status).toBe(201);
  });

  it('rejects an unassigned exercise in a named-day program before saving', async () => {
    const h = harness();
    const draft = program();
    draft.exercises.unshift({ ...draft.exercises[0], id: 'unassigned', slots: [] });
    expect((await h.save(draft)).status).toBe(400);
    expect(h.saved.size).toBe(0);
  });

  it('does not let an unassigned stored exercise displace the mapped exercise at a one-exercise cap', async () => {
    const h = harness();
    await h.save();
    const row = [...h.saved.values()][0];
    const exercises = program().exercises;
    row.exercises = JSON.stringify([{ ...exercises[0], id: 'unassigned', slots: [] }, ...exercises]);
    row.progressionRules = JSON.stringify({ maxExercisesPerSession: 1 });
    expect((await h.generate()).status).toBe(422);
    expect(h.workouts).toHaveLength(0);
    row.exercises = JSON.stringify(exercises);
    const good = await h.generate();
    expect(good.status).toBe(201);
    expect((object(good.jsonBody).steps as Row[]).filter(step => step.type === 'exercise').map(step => step.exerciseId)).toEqual(['demo']);
  });

  it('rejects a stored broken mapping instead of publishing an empty session', async () => {
    const h = harness();
    await h.save();
    const row = [...h.saved.values()][0];
    delete row.trainingDays;
    delete row.defaultSchedule;
    expect((await h.generate()).status).toBe(422);
    expect(h.workouts).toHaveLength(0);
  });

  it('continues returning an explicit rest day for a genuinely empty schedule', async () => {
    const h = harness();
    h.rest();
    const response = await h.generate();
    expect(response.status).toBe(200);
    expect(object(response.jsonBody).restDay).toBe(true);
    expect(h.workouts).toHaveLength(0);
  });
});

describe('workout generation edge cases', () => {
  it('loads the user profile and schedule concurrently', async () => {
    const h = harness({ trackConcurrentReads: true });
    await h.save();

    const response = await h.generate();

    expect(response.status).toBe(201);
    expect(h.maxProfileReadConcurrency()).toBe(2);
  });

  it('builds repetition and timed exercises from the correct current levels', async () => {
    const h = harness();
    await h.save();
    const row = [...h.saved.values()][0];
    const exercises = JSON.parse(String(row.exercises)) as Row[];
    exercises.push({
      id: 'hold', name: 'Static Hold', type: 'timed', technique: 'Hold steady.',
      defaultReps: 30, startLevel: 1, slots: ['day-a'],
    });
    row.exercises = JSON.stringify(exercises);
    row.trainingDays = JSON.stringify({
      'day-a': { label: 'A', exercises: ['demo', 'hold'] },
    });
    h.setLevels({
      [String(row.rowKey)]: {
        demo: { level: 3, sets: 2, reps: 7 },
        hold: { durationSec: 45 },
      },
    });

    const response = await h.generate();
    expect(response.status).toBe(201);
    const steps = (object(response.jsonBody).steps as Row[]).filter(step => step.type === 'exercise');
    expect(steps.filter(step => step.exerciseId === 'demo')).toMatchObject([
      { meta: 'Level 3 · Set 1 of 2', planned: 7 },
      { meta: 'Level 3 · Set 2 of 2', planned: 7 },
    ]);
    expect(steps.find(step => step.exerciseId === 'hold')).toMatchObject({
      tempo: 'hold', timer: 45, planned: 45,
    });
  });

  it('resolves a training-day type from its scheduled position when no weekday default exists', async () => {
    const h = harness();
    await h.save();
    const row = [...h.saved.values()][0];
    row.defaultSchedule = JSON.stringify({});
    h.setSchedule([{ programId: String(row.rowKey), slot: 'morning' }]);

    const response = await h.generate();
    expect(response.status).toBe(201);
    expect(object(response.jsonBody).title).toBe('Synthetic program (A)');
    expect((object(response.jsonBody).steps as Row[]).some(step => step.exerciseId === 'demo')).toBe(true);
  });

  it('rotates toward exercises that have not been done as recently when capped', async () => {
    const h = harness();
    await h.save();
    const row = [...h.saved.values()][0];
    const exercises = JSON.parse(String(row.exercises)) as Row[];
    exercises.push(
      { ...exercises[0], id: 'older', name: 'Older', slots: ['day-a'] },
      { ...exercises[0], id: 'recent', name: 'Recent', slots: ['day-a'] },
    );
    row.exercises = JSON.stringify(exercises);
    row.trainingDays = JSON.stringify({
      'day-a': { label: 'A', exercises: ['demo', 'older', 'recent'] },
    });
    // Sets in the shape the workout screen sends, not hand-written ids.
    const sets = await setsFromWorkoutScreen(h);
    row.progressionRules = JSON.stringify({ maxExercisesPerSession: 1 });
    h.setLogs([
      { date: '2026-09-03', exercises: [sets.get('older')] },
      { date: '2026-09-05', exercises: [sets.get('recent')] },
      { date: '2026-09-04', exercises: [sets.get('demo')] },
    ]);

    const response = await h.generate();
    expect(response.status).toBe(201);
    expect((object(response.jsonBody).steps as Row[])
      .filter(step => step.type === 'exercise').map(step => step.exerciseId)).toEqual(['older']);
  });

  it('fills the minimum exercise count from recently trained exercises when necessary', async () => {
    const h = harness();
    await h.save();
    const sets = await setsFromWorkoutScreen(h);
    h.setLogs([{ date: '2026-09-06', exercises: [sets.get('demo')] }]);

    const response = await h.generate();
    expect(response.status).toBe(201);
    expect((object(response.jsonBody).steps as Row[])
      .filter(step => step.type === 'exercise').map(step => step.exerciseId)).toEqual(['demo']);
  });

  it('selects evening slots and includes recent history in the workout', async () => {
    const h = harness();
    await h.save();
    const row = [...h.saved.values()][0];
    h.setSchedule([
      { programId: String(row.rowKey), slot: 'morning' },
      { programId: String(row.rowKey), slot: 'evening' },
    ]);
    const sets = await setsFromWorkoutScreen(h);
    h.setLogs([
      { date: '2026-09-06', exercises: [sets.get('demo')] },
      { date: '2026-09-05', exercises: [] },
    ]);

    const response = await h.generate('', 'evening');
    expect(response.status).toBe(201);
    expect(object(response.jsonBody)).toMatchObject({
      type: 'evening', streak: 3,
      previousResults: [{ exerciseId: 'demo', programId: row.rowKey, timed: false, actual: 2 }],
    });
  });
});

describe('progression from the workout screen', () => {
  // The repetition exercise plus a timed hold that starts on the first plank step.
  function programWithHold() {
    const draft = program();
    return {
      ...draft,
      exercises: [...draft.exercises, {
        id: 'hold', name: 'Hold', type: 'timed' as const, defaultSets: 1, defaultReps: 30,
        technique: 'Hold steady.', tempo: 'hold', restBetweenSets: 0, startLevel: 1, slots: ['day-a'],
      }],
      trainingDays: { 'day-a': { exercises: ['demo', 'hold'], label: 'A' } },
    };
  }

  async function today(h: ReturnType<typeof harness>): Promise<Row> {
    const response = await h.generate();
    expect(response.status).toBe(201);
    return object(response.jsonBody);
  }

  function targets(workout: Row): unknown[][] {
    return (workout.steps as Row[])
      .filter(step => step.type === 'exercise')
      .map(step => [step.exerciseId, step.planned]);
  }

  const loggedSet = (fields: Row = {}) => ({
    name: 'Demo', set: 'Set 1', planned: 2, actual: 2, difficulty: 'easy', notes: '', ...fields,
  });

  it('sends every set with the exercise, program and timing of its step', async () => {
    const h = harness();
    const programId = object((await h.save(programWithHold())).jsonBody).id;

    const log = await logFromWorkoutScreen(await today(h), 'easy');

    expect(log.exercises).toEqual([
      {
        name: 'Demo', set: 'Level 1 · Set 1 of 1', planned: 2, actual: 2, difficulty: 'easy', notes: '',
        exerciseId: 'demo', programId, timed: false,
      },
      {
        name: 'Hold', set: expect.any(String), planned: 30, actual: 30, difficulty: 'easy', notes: '',
        exerciseId: 'hold', programId, timed: true,
      },
    ]);
  });

  it('adds two reps, and moves a hold to the next plank step, after two easy sessions', async () => {
    const h = harness({ handlers: ['program-management', 'workouts', 'logs'] });
    await h.save(programWithHold());
    let workout = await today(h);
    expect(targets(workout)).toEqual([['demo', 2], ['hold', 30]]);

    expect((await h.log(await logFromWorkoutScreen(workout, 'easy'))).status).toBe(201);
    workout = await today(h);
    // One easy session is not enough.
    expect(targets(workout)).toEqual([['demo', 2], ['hold', 30]]);

    expect((await h.log(await logFromWorkoutScreen(workout, 'easy'))).status).toBe(201);
    workout = await today(h);
    expect(targets(workout)).toEqual([['demo', 4], ['hold', 45]]);
    expect((workout.steps as Row[]).find(step => step.exerciseId === 'hold')).toMatchObject({ timer: 45 });
  });

  it('uses each logged program’s threshold and increment, including for timed holds', async () => {
    const h = harness({ handlers: ['program-management', 'logs'] });
    const draft = programWithHold();
    const fast = object((await h.save({
      ...draft, name: 'Fast', progressionRules: { ...draft.progressionRules, consecutiveEasyThreshold: 1, repsIncrement: 3 },
    })).jsonBody).id as string;
    const slow = object((await h.save({
      ...draft, name: 'Slow', progressionRules: { ...draft.progressionRules, consecutiveEasyThreshold: 3, repsIncrement: 5 },
    })).jsonBody).id as string;
    const sets = [fast, slow].flatMap(programId => [
      loggedSet({ programId, exerciseId: 'demo' }),
      loggedSet({ programId, exerciseId: 'hold', timed: true }),
    ]);

    for (const [fastReps, slowReps, fastHold, slowHold] of [
      [5, 2, 45, 30], [8, 2, 60, 30], [11, 7, 90, 45],
    ]) {
      expect((await h.log({ date: '2026-09-07', exercises: sets })).status).toBe(201);
      expect(object(object(h.levels()[fast]).demo).reps).toBe(fastReps);
      expect(object(object(h.levels()[slow]).demo).reps).toBe(slowReps);
      expect(object(object(h.levels()[fast]).hold).durationSec).toBe(fastHold);
      expect(object(object(h.levels()[slow]).hold).durationSec).toBe(slowHold);
    }
  });

  it.each([undefined, '{', 'null', JSON.stringify({ repsIncrement: -1, consecutiveEasyThreshold: 1.5 })])(
    'uses legacy defaults for missing or invalid progression rules: %s', async rules => {
      const h = harness({ handlers: ['program-management', 'logs'] });
      const id = object((await h.save()).jsonBody).id as string;
      [...h.saved.values()][0].progressionRules = rules;
      const log = { date: '2026-09-07', exercises: [loggedSet({ programId: id, exerciseId: 'demo' })] };
      expect((await h.log(log)).status).toBe(201);
      expect(object(object(h.levels()[id]).demo).reps).toBe(2);
      expect((await h.log(log)).status).toBe(201);
      expect(object(object(h.levels()[id]).demo).reps).toBe(4);
    },
  );

  it('resets a custom threshold on mixed ratings and falls back per invalid rule', async () => {
    const h = harness({ handlers: ['program-management', 'logs'] });
    const id = object((await h.save({
      ...program(), progressionRules: { consecutiveEasyThreshold: 3, repsIncrement: 0 },
    })).jsonBody).id as string;
    const set = loggedSet({ programId: id, exerciseId: 'demo' });
    const log = async (exercises: Row[]) => {
      expect((await h.log({ date: '2026-09-07', exercises })).status).toBe(201);
      return object(object(h.levels()[id]).demo);
    };

    expect(await log([set])).toMatchObject({ reps: 2, consecutiveEasy: 1 });
    expect(await log([set, { ...set, difficulty: 'hard' }])).toMatchObject({ reps: 2, consecutiveEasy: 0 });
    expect(await log([set])).toMatchObject({ reps: 2, consecutiveEasy: 1 });
    expect(await log([set])).toMatchObject({ reps: 2, consecutiveEasy: 2 });
    expect(await log([set])).toMatchObject({ reps: 4, consecutiveEasy: 0 });
  });

  it('rests exercises logged from the workout screen and rotates to the others', async () => {
    const h = harness({ handlers: ['program-management', 'workouts', 'logs'] });
    const draft = program();
    const ids = ['demo', 'second', 'third', 'fourth', 'fifth', 'sixth'];
    await h.save({
      ...draft,
      exercises: ids.map(id => ({ ...draft.exercises[0], id, name: `Exercise ${id}` })),
      trainingDays: { 'day-a': { exercises: ids, label: 'A' } },
      progressionRules: { ...draft.progressionRules, maxExercisesPerSession: 3 },
    });
    const exerciseIds = (workout: Row) => targets(workout).map(([id]) => id);

    let workout = await today(h);
    expect(exerciseIds(workout)).toEqual(['demo', 'second', 'third']);
    expect((await h.log(await logFromWorkoutScreen(workout, 'normal'))).status).toBe(201);

    workout = await today(h);
    expect(exerciseIds(workout)).toEqual(['fourth', 'fifth', 'sixth']);
  });

  it('ignores levels and sets saved before logged sets carried their ids', async () => {
    const h = harness({ handlers: ['program-management', 'workouts', 'logs'] });
    await h.save();
    // What progression used to write: levels under "default", keyed by display name.
    const legacy = { default: { Demo: { level: 1, sets: 2, reps: 9, consecutiveEasy: 1 }, Broken: 'not a level' } };
    h.setLevels(structuredClone(legacy));
    const workout = await today(h);
    expect(targets(workout)).toEqual([['demo', 2]]);

    for (const _session of [1, 2]) {
      const log = await logFromWorkoutScreen(workout, 'easy');
      const oldShape = (log.exercises as Row[])
        .map(({ exerciseId: _exercise, programId: _program, timed: _timed, ...set }) => set);
      expect((await h.log({ ...log, exercises: oldShape })).status).toBe(201);
    }

    // Not mapped onto the program: those levels counted from a placeholder, not the program.
    expect(h.levels()).toEqual(legacy);
    expect(targets(await today(h))).toEqual([['demo', 2]]);
  });

  it('takes the user from sign-in and ignores a program the user cannot open', async () => {
    const h = harness({ handlers: ['program-management', 'workouts', 'logs'] });
    await h.save();
    const workout = await today(h);
    // The program now belongs to another user.
    [...h.saved.values()][0].partitionKey = 'someone-else';

    for (const _session of [1, 2]) {
      const log = await logFromWorkoutScreen(workout, 'easy');
      expect((await h.log({ ...log, userId: 'someone-else' })).status).toBe(201);
    }

    expect(h.levels()).toEqual({});
    expect(h.logRows.map(row => row.partitionKey)).toEqual(['synthetic', 'synthetic']);
    expect(h.logRows.map(row => object(JSON.parse(String(row.data))).userId)).toEqual(['synthetic', 'synthetic']);
  });

  it.each<[string, unknown]>([
    ['a body that is not an object', null],
    ['a body that is a list', [loggedSet()]],
    ['sets that are not a list', { date: '2026-09-07', exercises: 'Demo' }],
    ['a set that is not an object', { date: '2026-09-07', exercises: ['Demo'] }],
    ['an exercise id that is not text', { date: '2026-09-07', exercises: [loggedSet({ exerciseId: 7 })] }],
    ['an empty program id', { date: '2026-09-07', exercises: [loggedSet({ programId: '' })] }],
    ['a padded exercise id', { date: '2026-09-07', exercises: [loggedSet({ exerciseId: ' demo' })] }],
    ['an over-long program id', { date: '2026-09-07', exercises: [loggedSet({ programId: 'p'.repeat(101) })] }],
    ['a timed flag that is not true or false', { date: '2026-09-07', exercises: [loggedSet({ timed: 'yes' })] }],
    ['more sets than a session holds', {
      date: '2026-09-07', exercises: Array.from({ length: 201 }, () => loggedSet()),
    }],
    ['sets from more programs than a session holds', {
      date: '2026-09-07', exercises: Array.from({ length: 11 }, (_, i) => loggedSet({ programId: `program-${i}` })),
    }],
  ])('rejects a log with %s and saves nothing', async (_case, body) => {
    const h = harness({ handlers: ['logs'] });

    const response = await h.log(body);

    expect(response.status).toBe(400);
    expect(h.logRows).toHaveLength(0);
    expect(h.levels()).toEqual({});
  });
});

describe('bounded optional coaching', () => {
  it('accepts valid display strings and preserves the deterministic exercise', async () => {
    const h = harness({ configured: true });
    await h.save();
    const response = await h.generate('Please use encouraging language.');
    expect(response.status).toBe(201);
    const workout = object(response.jsonBody);
    expect(workout.motivation).toBe('Ready when you are.');
    expect((workout.steps as Row[])[1].exerciseId).toBe('demo');
    expect((workout.steps as Row[])[1].aiTip).toBe('Move steadily.');
    expect(h.signals[0]).toBeInstanceOf(AbortSignal);
    const messages = h.calls[0].messages as Row[];
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).not.toContain('Please use encouraging language.');
    expect(messages[1].content).toContain('Please use encouraging language.');
    expect(renderToStaticMarkup(createElement('div', null, String(workout.motivation)))).toContain('Ready');
  });

  it.each([
    ['en', 'Exclude the demo exercise.'],
    ['ru', 'Уберите упражнение demo.'],
    ['lv', 'Izlaidiet vingrinājumu demo.'],
    ['es', 'Omite el ejercicio demo.'],
  ])('explicitly rejects structural requests in %s without saving', async (locale, note) => {
    const h = harness({
      configured: true, locale,
      content: JSON.stringify({ unsupportedAdjustment: true, motivation: '', tips: ['', '', ''] }),
    });
    await h.save();
    const response = await h.generate(note);
    expect(response.status).toBe(422);
    expect(object(response.jsonBody).code).toBe('unsupported_adjustment');
    expect(object(response.jsonBody).error).not.toMatch(/^error\./);
    if (locale !== 'en') expect(object(response.jsonBody).error).not.toContain('Coaching notes');
    expect(h.workouts).toHaveLength(0);
  });

  it('does not silently ignore a note when coaching is unavailable', async () => {
    const h = harness();
    await h.save();
    const response = await h.generate('Please use encouraging language.');
    expect(response.status).toBe(503);
    expect(h.workouts).toHaveLength(0);
  });

  it('keeps a note-free workout usable during a provider outage with an explicit status', async () => {
    const h = harness({ configured: true, providerError: true });
    await h.save();
    const response = await h.generate();
    expect(response.status).toBe(201);
    expect(object(response.jsonBody).coachingStatus).toBe('unavailable');
    expect(h.workouts).toHaveLength(1);
  });

  it.each([
    null,
    { motivation: null, tips: ['', 'tip', ''] },
    { motivation: { text: 'bad' }, tips: ['', 'tip', ''] },
    { motivation: 'ok', tips: ['', { text: 'bad' }, ''] },
    { motivation: 'ok', tips: null },
    { motivation: '', tips: ['', '', ''] },
    { motivation: '', tips: ['', '', ''], unsupportedAdjustment: true },
    { motivation: 'ok', tips: ['misaligned'] },
    { motivation: 'x'.repeat(401), tips: ['', 'tip', ''] },
    { motivation: 'ok', tips: ['', 'x'.repeat(241), ''] },
  ])('discards malformed coaching with an explicit fallback status: %j', async content => {
    const h = harness({ configured: true, content: JSON.stringify(content) });
    await h.save();
    const response = await h.generate();
    expect(response.status).toBe(201);
    const workout = object(response.jsonBody);
    expect(workout.coachingStatus).toBe('invalid_response');
    expect(workout.motivation).toBeUndefined();
    expect((workout.steps as Row[])[1].aiTip).toBeUndefined();
    expect(JSON.parse(String(h.workouts[0].data)).motivation).toBeUndefined();
  });

  it('rejects an incomplete response even if its JSON is valid', async () => {
    const h = harness({ configured: true, finishReason: 'length' });
    await h.save();
    expect(object((await h.generate()).jsonBody).coachingStatus).toBe('invalid_response');
  });

  it('requires a complete intent decision before accepting a note', async () => {
    const h = harness({
      configured: true, content: JSON.stringify({ motivation: 'ok', tips: ['', 'tip', ''] }),
    });
    await h.save();
    expect((await h.generate('Please encourage me.')).status).toBe(503);
    expect(h.workouts).toHaveLength(0);
  });

  it.each([
    { date: 'invalid' }, { date: '2026-02-30' }, { date: '2026-09-07', session: 'invalid' },
    { date: '2026-09-07', userNote: {} }, { date: '2026-09-07', userNote: 'a'.repeat(501) },
    { date: '2026-09-07', adjustments: ['demo'] },
  ])('rejects invalid or unsupported request fields before generation: %j', async input => {
    const h = harness({ configured: true });
    expect((await h.routes.generateWorkout(request(input))).status).toBe(400);
    expect(h.calls).toHaveLength(0);
    expect(h.workouts).toHaveLength(0);
  });
});

describe('Azure OpenAI request shape', () => {
  const luna = 'gpt-6-luna';
  const oldKeys = ['max_completion_tokens', 'messages', 'response_format', 'temperature'];
  const deployments = [luna, 'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-6-luna-eu', 'synthetic'];
  const extractionInput = { text: 'Synthetic methodology describing the Demo exercise.', fileName: 'synthetic.txt' };

  function expectRequest(
    sent: { url: string; headers: Record<string, string> }, body: Row,
    { deployment, temperature, maxCompletionTokens }:
      { deployment: string; temperature: number; maxCompletionTokens: number },
  ) {
    expect(sent.url).toBe(
      `https://example.invalid/openai/deployments/${deployment}/chat/completions?api-version=2024-02-01`,
    );
    expect(sent.headers).toEqual({ 'Content-Type': 'application/json', 'api-key': 'synthetic' });
    expect(Object.keys(body).sort()).toEqual(deployment === luna ? [...oldKeys, 'reasoning_effort'].sort() : oldKeys);
    expect(body).toMatchObject({
      temperature, max_completion_tokens: maxCompletionTokens, response_format: { type: 'json_object' },
    });
    expect(body.reasoning_effort).toBe(deployment === luna ? 'none' : undefined);
  }

  it.each(deployments)('sends the coaching request in a shape the %s deployment accepts', async deployment => {
    const h = harness({ configured: true, deployment });
    await h.save();
    expect((await h.generate('Please use encouraging language.')).status).toBe(201);
    expect(h.calls).toHaveLength(1);
    expectRequest(h.requests[0], h.calls[0], { deployment, temperature: 0.7, maxCompletionTokens: 500 });
  });

  it.each(deployments)('sends both extraction passes in a shape the %s deployment accepts', async deployment => {
    const h = harness({
      configured: true, deployment, responses: [JSON.stringify(program()), JSON.stringify(program())],
    });
    expect((await h.routes.extractProgram(request(extractionInput))).status ?? 200).toBe(200);
    expect(h.calls).toHaveLength(2);
    expectRequest(h.requests[0], h.calls[0], { deployment, temperature: 0.2, maxCompletionTokens: 8192 });
    expectRequest(h.requests[1], h.calls[1], { deployment, temperature: 0.2, maxCompletionTokens: 16384 });
  });

  it.each([
    { deployment: '', extractionDeployment: '', expected: luna },
    { deployment: 'gpt-4o', extractionDeployment: '', expected: 'gpt-4o' },
    { deployment: 'gpt-4o', extractionDeployment: luna, expected: luna },
    { deployment: luna, extractionDeployment: 'gpt-4.1', expected: 'gpt-4.1' },
  ])('resolves the extraction deployment: %j', async ({ deployment, extractionDeployment, expected }) => {
    const h = harness({
      configured: true, deployment, extractionDeployment,
      responses: [JSON.stringify(program()), JSON.stringify(program())],
    });
    expect((await h.routes.extractProgram(request(extractionInput))).status ?? 200).toBe(200);
    expect(h.calls).toHaveLength(2);
    expectRequest(h.requests[0], h.calls[0], { deployment: expected, temperature: 0.2, maxCompletionTokens: 8192 });
  });

  it('builds every chat-completions body through the shared helper', () => {
    const root = path.resolve('api', 'src');
    const sources = readdirSync(root, { recursive: true }).map(String).filter(file => file.endsWith('.ts'))
      .map(file => ({ file: file.replaceAll('\\', '/'), text: readFileSync(path.join(root, file), 'utf8') }));
    const callers = sources.filter(source => source.text.includes('/chat/completions'));
    expect(callers.map(source => source.file)).toEqual(
      expect.arrayContaining(['functions/workouts.ts', 'services/extraction.ts']),
    );
    for (const source of callers) expect(source.text).toContain('buildChatBody(');
    for (const source of sources.filter(item => item.file !== 'services/chat-request.ts')) {
      expect(source.text, source.file).not.toMatch(/\bmax_tokens\b|\bmax_completion_tokens\b|\breasoning_effort\b/);
    }
  });

  it.each(['.env.example', path.join('api', 'local.settings.json.example')])(
    '%s does not default to a retiring model',
    file => {
      expect(readFileSync(path.resolve(file), 'utf8')).not.toMatch(/gpt-4o|gpt-4\.1|o4-mini|o3-mini/i);
    },
  );
});

describe('exercise renderer', () => {
  it.each([ExerciseStepCard, TimedExerciseStep])('does not crash on an older persisted object-valued tip (%#)', component => {
    const step: ExerciseStep = {
      type: 'exercise', name: 'Demo', meta: 'Set 1', technique: 'Steady.',
      tempo: '2-1-2', planned: 2, rest: 30,
    };
    Object.assign(step, { aiTip: { text: 'invalid' } });
    expect(() => renderToStaticMarkup(createElement(component, {
      step, previousResults: [], onComplete() {},
    }))).not.toThrow();
  });

  it.each(['en', 'ru', 'lv', 'es'])('renders localized invalid-coaching feedback and valid text in %s', async language => {
    const i18n = createInstance();
    await i18n.init({ lng: language, resources: {
      en: { translation: en }, ru: { translation: ru }, lv: { translation: lv }, es: { translation: es },
    } });
    const bad = { motivation: '', coachingStatus: 'invalid_response' as const };
    Object.assign(bad, { motivation: { text: 'Invalid child' } });
    const render = (workout: Parameters<typeof WorkoutCoaching>[0]['workout']) => renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(WorkoutCoaching, { workout })),
    );
    expect(render(bad)).toContain('role="status"');
    expect(render(bad)).not.toContain('Invalid child');
    expect(render(bad)).toContain(i18n.t('workout.coachingUnavailable'));
    expect(render({ motivation: 'Keep it steady.', coachingStatus: 'added' })).toContain('Keep it steady.');
    expect(i18n.t('workout.noteHelp')).not.toBe('workout.noteHelp');
  });
});

describe('dashboard exercise trends', () => {
  const logged = (name: string, label: string, planned: number, actual: number, difficulty: string) => ({
    name, set: label, planned, actual, difficulty, notes: '',
  });
  // Stored out of date order. 3 Nov is a skipped day, 4 Nov has two sessions, 5 Nov logged
  // no sets, and the plank is timed, so its sets record seconds held rather than reps.
  const trainingLogs = (): Row[] => [
    { date: '2026-11-04', workout: 'Synthetic evening', durationMin: 15, bodyWeightKg: null, exercises: [
      logged('Full Push-ups', 'Level 5 · Set 1 of 1', 12, 13, 'easy'),
      logged('Plank', 'Hold · 60s', 60, 60, 'normal'),
    ] },
    { date: '2026-11-02', workout: 'Synthetic push', durationMin: 30, bodyWeightKg: 80.4, exercises: [
      logged('Full Push-ups', 'Level 5 · Set 1 of 2', 12, 12, 'easy'),
      logged('Full Push-ups', 'Level 5 · Set 2 of 2', 12, 10, 'normal'),
      logged('Plank', 'Hold · 45s', 45, 45, 'easy'),
    ] },
    { date: '2026-11-06', workout: 'Synthetic full body', durationMin: 25, bodyWeightKg: 80.1, exercises: [
      logged('Full Push-ups', 'Level 5 · Set 1 of 2', 14, 14, 'easy'),
      logged('Full Push-ups', 'Level 5 · Set 2 of 2', 14, 14, 'easy'),
      logged('Full Squats', 'Level 5 · Set 1 of 1', 11, 11, 'easy'),
    ] },
    { date: '2026-11-05', workout: 'Synthetic mobility', durationMin: 10, bodyWeightKg: null, exercises: [] },
    { date: '2026-11-04', workout: 'Synthetic legs', durationMin: 35, bodyWeightKg: null, exercises: [
      logged('Full Squats', 'Level 5 · Set 1 of 2', 11, 11, 'normal'),
      logged('Full Squats', 'Level 5 · Set 2 of 2', 11, 9, 'hard'),
      logged('Plank', 'Hold · 60s', 60, 52, 'hard'),
    ] },
  ];

  async function dashboard(logs: Row[]): Promise<Row> {
    const h = harness({ handlers: ['logs'] });
    h.setLogs(logs);
    const response = await h.routes.getDashboard(request(null));
    expect(response.status ?? 200).toBe(200);
    return object(response.jsonBody);
  }

  function chartData(tree: ReactNode, title: string, chart: unknown): Row | undefined {
    const card = elements(tree, 'div').find(div => div.props.className === 'card'
      && elements(div.props.children as ReactNode, 'label').some(label => label.props.children === title));
    const [element] = card ? elements(card.props.children as ReactNode, chart) : [];
    return element ? object(element.props.data) : undefined;
  }

  it('returns the best set per exercise and the difficulty counts for each training date', async () => {
    const stats = await dashboard(trainingLogs());

    expect(stats.repsPerExercise).toEqual([
      { date: '2026-11-02', exercise: 'Full Push-ups', reps: 12 },
      { date: '2026-11-02', exercise: 'Plank', reps: 45 },
      { date: '2026-11-04', exercise: 'Full Push-ups', reps: 13 },
      { date: '2026-11-04', exercise: 'Full Squats', reps: 11 },
      { date: '2026-11-04', exercise: 'Plank', reps: 60 },
      { date: '2026-11-06', exercise: 'Full Push-ups', reps: 14 },
      { date: '2026-11-06', exercise: 'Full Squats', reps: 11 },
    ]);
    expect(stats.difficultyDistribution).toEqual([
      { date: '2026-11-02', easy: 2, normal: 1, hard: 0 },
      { date: '2026-11-04', easy: 1, normal: 2, hard: 2 },
      { date: '2026-11-06', easy: 3, normal: 0, hard: 0 },
    ]);
    const counted = (stats.difficultyDistribution as Row[])
      .reduce((sum, day) => sum + Number(day.easy) + Number(day.normal) + Number(day.hard), 0);
    expect(counted).toBe(trainingLogs().flatMap(log => log.exercises as Row[]).length);
  });

  it.each<[string, Row[]]>([
    ['no logs', []],
    ['only a log without sets', [{ date: '2026-11-05', durationMin: 10, bodyWeightKg: 80.2, exercises: [] }]],
  ])('keeps both trend charts hidden with %s', async (_case, logs) => {
    const stats = await dashboard(logs);
    expect(stats).toMatchObject({ repsPerExercise: [], difficultyDistribution: [] });

    const tree = renderPage({
      file: 'Dashboard', initialState: [stats, false, [], null], translate: key => key, api: {},
    }).tree();
    expect(chartData(tree, 'dashboard.repsChart', LineChart)).toBeUndefined();
    expect(chartData(tree, 'dashboard.difficultyChart', BarChart)).toBeUndefined();
  });

  it.each(['en', 'ru', 'lv', 'es'])('renders both trend charts from the dashboard response in %s', async language => {
    const stats = await dashboard(trainingLogs());
    const i18n = createInstance();
    await i18n.init({ lng: language, resources: {
      en: { translation: en }, ru: { translation: ru }, lv: { translation: lv }, es: { translation: es },
    } });
    const tree = renderPage({
      file: 'Dashboard', initialState: [stats, false, [], null],
      translate: (key, options) => i18n.t(key, options), api: {}, language,
    }).tree();
    const labels = ['2026-11-02', '2026-11-04', '2026-11-06'].map(date => formatShortDate(date, language));

    expect(chartData(tree, i18n.t('dashboard.repsChart'), LineChart)).toMatchObject({
      labels,
      datasets: [
        { label: 'Full Push-ups', data: [12, 13, 14] },
        { label: 'Plank', data: [45, 60, null] },
        { label: 'Full Squats', data: [null, 11, 11] },
      ],
    });
    expect(chartData(tree, i18n.t('dashboard.difficultyChart'), BarChart)).toMatchObject({
      labels,
      datasets: [
        { label: i18n.t('workout.easy'), data: [2, 1, 3] },
        { label: i18n.t('workout.normal'), data: [1, 2, 0] },
        { label: i18n.t('workout.hard'), data: [0, 2, 0] },
      ],
    });
  });
});
