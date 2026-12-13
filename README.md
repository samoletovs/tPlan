# tPlan

tPlan is an AI-assisted training coach that turns structured training
methodologies into progressive workout plans.

## Solution flow

The program and training history determine the workout. Optional AI coaching
can explain or encourage; it cannot change the exercises, sets or schedule.

```mermaid
flowchart TD
    Program["Scheduled program and training day"] --> Plan["Build the workout using progression rules"]
    History["Recent workout logs"] --> Plan
    Plan --> Workout["Present the workout, with coaching text if available"]
    Workout --> Train["Athlete trains and logs results and difficulty"]
    Train --> History
```

Follow [workout generation](api/src/functions/workouts.ts) and
[logging and progression updates](api/src/functions/logs.ts). If a requested
coaching note cannot be honored, generation reports that instead of silently saving.

## Research question

tPlan tests the NauroLabs question **"Where's the AI-human boundary?"** It asks
whether AI can act as a coach by interpreting a methodology, adapting a plan
from workout feedback, and explaining progress without taking control away
from the athlete.

## What it does

- Generates and schedules workouts from structured program definitions.
- Tracks reps, difficulty, notes, body weight, and progression.
- Applies deterministic progression rules and remembers selected user facts.
- Supports English, Russian, Latvian, and Spanish.
- Includes social challenges and leaderboards as motivation experiments.

## Coaching and program contracts

Workout structure is deterministic. The optional note requests coaching style or
encouragement, not exercise, set, repetition, or schedule changes. The model must
return an explicit supported/unsupported decision; structural requests it identifies
are rejected before saving. An unavailable or invalid decision with a note also
prevents saving, so the note is not silently ignored. Remove the note to generate
the unchanged program without coaching.

Without a note, unavailable or invalid AI display fields are discarded and the
workout remains usable with a localized status notice. Tips are bounded strings
aligned to the complete step list; the model cannot modify the exercises.

Reviewed program extractions preserve training-day mappings, default schedules, and
exercise slots through save/read/generate. Inconsistent mappings and unintentionally
empty training sessions are rejected. Legacy unrestricted programs and explicit
rest days remain supported.

An older damaged upload does not block the program catalog. It remains visible as
**needs repair**, with its existing delete controls; healthy programs remain usable.
Damaged programs cannot be newly scheduled or run, but existing schedule entries
can be removed. Re-upload a corrected copy rather than guessing a lost mapping.
When named training days exist, every exercise must belong to at least one day;
empty exercise slots are only supported by genuinely unrestricted legacy programs.

## Progression contract

Levels are stored per program exercise. Every set the workout screen logs carries the
`exerciseId` and `programId` of the step it completes, and whether it was a timed hold.
Saving the log updates the level that the next workout is generated from, and rest-day
rotation uses the same two ids. Two consecutive sessions rated easy add two reps; a timed
hold moves through 30, 45, 60, 90 and 120 seconds. Only programs the user can open count.
Sets logged before they carried ids change no level, and the `default` levels that older
logs wrote, keyed by display name, are left unread.

## Stack

- React 19, TypeScript, Vite, i18next, and Chart.js
- Azure Functions (Node.js 20)
- Azure Table Storage
- Azure Static Web Apps authentication and hosting

## Run locally

Use Node.js 22 (22.13.0 or later) for frontend development and CI, meeting
ESLint's minimum version. Vitest 5 no longer supports Node.js 20; the hosted
API runtime is configured separately.

```powershell
npm install
Copy-Item .env.example .env
Copy-Item api\local.settings.json.example api\local.settings.json
npm run dev
```

Before submitting a change:

```powershell
npm run lint
npm test
npm run build --prefix api
npm run build
```

`tests/workout-contracts.test.ts` runs actual extraction, program, workout and
dashboard handlers with synthetic responses and in-memory storage, plus React renderer
checks. It does not contact the model or storage services.
Catalog recovery checks also render the actual Programs and Schedule pages with
injected state, exercise their delete/toggle callbacks, and use mocked APIs. Dashboard
checks render the actual Dashboard page from the handler's exercise and difficulty
trends, with chart components stubbed. Progression checks complete generated workouts
on the actual set screens, save them through the workout page and the logging handler,
and generate the next workout. These are local source-level regressions,
not browser or hosted Functions integration tests.

## Status

**Active research prototype.** Workout generation, logging, deterministic
progression, multilingual UI, memory controls, and social experiments are
implemented, including user-uploaded program extraction and review.

## License

MIT
