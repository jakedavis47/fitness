import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import Dexie from 'dexie'
import ts from 'typescript'
import { findPreviousExerciseSession } from '../src/exercise-history.ts'
import { installSyncOutbox } from '../src/sync-outbox.ts'

async function setup(t) {
  const db = new Dexie(`routine-updates-${crypto.randomUUID()}`)
  db.version(1).stores({ exercises: 'id', routines: 'id', workouts: 'id', sets: 'id', syncQueue: 'id, userId, queuedAt' })
  installSyncOutbox(db, () => 'owner', () => {})
  const module = { exports: {} }
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(new URL('../src/routine-updates.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, { module, exports: module.exports, require: () => ({ db }) })
  t.after(() => db.delete())
  return { db, ...module.exports }
}

test('saved hypertrophy presses change once, preserving targets, personal edits, and machine history', async t => {
  const { db, updateHypertrophyPresses } = await setup(t)
  const target = { exerciseId: 'machine-chest-press', targetSets: 4, minReps: 6, maxReps: 10, restSeconds: 90, supersetGroup: 'A', supersetOrder: 1 }
  const lower = { id: 'built-in-hypertrophy-lower', name: 'My Lower', notes: 'Use a neutral grip on the machine press, a seated or lying leg curl. My own cue.', exercises: [{ exerciseId: 'leg-press', targetSets: 3 }, target] }
  const full = { id: 'built-in-hypertrophy-full-body', name: 'My Full Body', notes: 'Machine press is the selected chest-press option; flat neutral-grip dumbbell press is an alternative.', exercises: [{ ...target, targetSets: 3 }] }
  const original = { id: 'built-in-lift-a2', name: 'Lift A2', exercises: [target] }
  const custom = { id: 'custom', name: 'My own routine', exercises: [target] }
  const machine = { id: 'machine-chest-press', name: 'Machine press', weightInputMode: 'plates' }
  const incline = { id: 'incline-db-press', name: 'Incline DB press' }
  await db.exercises.bulkAdd([machine, incline])
  await db.routines.bulkAdd([lower, full, original, custom])
  const workout = { id: 'old-machine-workout', name: 'Hypertrophy 2', date: '2026-11-29', finishedAt: '2026-11-29T18:00:00Z', exerciseIds: ['machine-chest-press'] }
  const active = { ...workout, id: 'active', finishedAt: undefined }
  const set = { id: 'old-set', workoutId: workout.id, exerciseId: 'machine-chest-press', order: 0, weight: 150, reps: 10 }
  await db.workouts.bulkAdd([workout, active])
  await db.sets.add(set)
  await db.syncQueue.clear()

  assert.equal(await updateHypertrophyPresses(), true)
  const updatedLower = await db.routines.get(lower.id)
  const updatedFull = await db.routines.get(full.id)
  assert.equal(updatedLower.name, lower.name)
  assert.deepEqual(updatedLower.exercises, [lower.exercises[0], { ...target, exerciseId: 'flat-db-press' }])
  assert.deepEqual(updatedFull.exercises, [{ ...full.exercises[0], exerciseId: 'flat-db-press' }])
  assert.ok(updatedLower.notes.includes('neutral or slightly angled grip on the flat DB press'))
  assert.ok(updatedLower.notes.endsWith('My own cue.'))
  assert.ok(!updatedFull.notes.includes('Machine press'))
  assert.equal(updatedLower.templateVersion, 2)
  assert.equal(updatedFull.templateVersion, 2)
  assert.deepEqual(await db.routines.get(original.id), original)
  assert.deepEqual(await db.routines.get(custom.id), custom)
  assert.deepEqual(await db.exercises.get(machine.id), machine)
  assert.deepEqual(await db.exercises.get(incline.id), incline)
  assert.deepEqual(await db.exercises.get('flat-db-press'), { id: 'flat-db-press', name: 'Flat DB press' })
  assert.deepEqual(await db.workouts.get(workout.id), workout)
  assert.deepEqual(await db.workouts.get(active.id), active)
  assert.deepEqual(await db.sets.toArray(), [set])
  assert.equal(findPreviousExerciseSession('flat-db-press', 'new', [workout], [set]), null)
  assert.deepEqual(findPreviousExerciseSession(machine.id, 'new', [workout], [set]), { workout, sets: [set] })
  const queued = await db.syncQueue.toArray()
  assert.equal(queued.length, 3)
  assert.ok(queued.every(change => change.userId === 'owner' && change.action === 'upsert'))
  assert.equal(await updateHypertrophyPresses(), false)
  assert.equal(await db.syncQueue.count(), queued.length)

  // A deliberate later switch back to the machine must survive startup/sync.
  await db.routines.update(lower.id, { exercises: [target] })
  assert.equal(await updateHypertrophyPresses(), false)
  assert.deepEqual((await db.routines.get(lower.id)).exercises, [target])
})

test('deleted routines stay deleted and customized exercise choices are preserved', async t => {
  const { db, updateHypertrophyPresses } = await setup(t)
  const custom = { id: 'built-in-hypertrophy-full-body', name: 'Custom press', notes: 'My notes', exercises: [{ exerciseId: 'incline-db-press', targetSets: 2 }] }
  await db.routines.add(custom)
  await updateHypertrophyPresses()
  assert.equal(await db.routines.get('built-in-hypertrophy-lower'), undefined)
  assert.deepEqual(await db.routines.get(custom.id), { ...custom, templateVersion: 2 })
  assert.equal(await db.exercises.count(), 0)
})

test('an existing flat press entry and routines containing both presses are not duplicated or renamed', async t => {
  const { db, updateHypertrophyPresses } = await setup(t)
  const exercise = { id: 'flat-db-press', name: 'My flat dumbbell press', weightInputMode: 'weight' }
  const routine = { id: 'built-in-hypertrophy-lower', name: 'Both presses', exercises: [
    { exerciseId: 'flat-db-press', targetSets: 2 }, { exerciseId: 'machine-chest-press', targetSets: 2 },
  ] }
  await db.exercises.add(exercise)
  await db.routines.add(routine)
  await updateHypertrophyPresses()
  assert.deepEqual(await db.exercises.toArray(), [exercise])
  assert.deepEqual((await db.routines.get(routine.id)).exercises, routine.exercises)
})
