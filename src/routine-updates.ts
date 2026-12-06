import { db, type Routine } from './db'

// Apply to saved and cloud-downloaded program copies once, keeping user edits
// and logged workouts intact. The version travels with each routine in sync.
export async function updateHypertrophyPresses(): Promise<boolean> {
  return db.transaction('rw', db.exercises, db.routines, async () => {
    const routines = await db.routines.bulkGet([
      'built-in-hypertrophy-lower',
      'built-in-hypertrophy-full-body',
    ])
    const outdated = routines.filter((routine): routine is Routine => !!routine && (routine.templateVersion ?? 1) < 2)
    if (!outdated.length) return false

    for (const routine of outdated) {
      const hasFlatPress = routine.exercises.some((target) => target.exerciseId === 'flat-db-press')
      const replaceMachinePress = !hasFlatPress && routine.exercises.some((target) => target.exerciseId === 'machine-chest-press')
      if (replaceMachinePress) {
        routine.exercises = routine.exercises.map((target) => target.exerciseId === 'machine-chest-press'
          ? { ...target, exerciseId: 'flat-db-press' }
          : target)
        if (routine.notes) {
          routine.notes = routine.notes
            .replace('Use a neutral grip on the machine press,', 'Use a neutral or slightly angled grip on the flat DB press,')
            .replace('Machine press is the selected chest-press option; flat neutral-grip dumbbell press is an alternative.', 'Use a neutral or slightly angled grip on the flat DB press.')
        }
      }
      if ((replaceMachinePress || hasFlatPress) && !(await db.exercises.get('flat-db-press'))) {
        await db.exercises.add({ id: 'flat-db-press', name: 'Flat DB press' })
      }
      await db.routines.put({ ...routine, templateVersion: 2 })
    }
    return true
  })
}
