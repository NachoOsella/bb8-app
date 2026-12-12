# Frozen pre-Phase-11 planner (`heuristic-p10`)

These files are `app/src/brain/autonomy/` exactly as they were at commit `ee3f506`, the last
commit before Phase 11, with only the import paths rewritten to point back into `app/src/`.
They exist so `tools/ml/phase10/evaluate.ts --variants heuristic-p10` measures the real
pre-Phase-11 planner. The Phase 11B rewrite (32-proposal pool, swept-disk information gain,
new scoring) and the Phase 11E hypothesis changes cannot be switched off inside the current
planner, so a switch-based baseline would not be the same planner.

- Tools only: never import these from `app/`. They do not ship.
- Do not edit them. Everything outside `brain/autonomy/` they depend on (planning, behaviors, map,
  simulator) is unchanged since `ee3f506`; if that stops being true, `heuristic-p10` drifts and
  must be re-checked against a worktree of `ee3f506` (doc 25, "Ablations").
- `SawtoothTrace.ts` is unchanged since `ee3f506`, so the app's copy is imported.

Regenerate (from the repository root):

```bash
for f in CandidatePlanner Phase10Explore SessionMemory StructureHypotheses features types; do
  git show ee3f506:app/src/brain/autonomy/$f.ts \
    | sed -E "s#from '\.\./\.\./shared/#from '../../../../app/src/shared/#; s#from '\.\./(planning|behaviors|map|ml)#from '../../../../app/src/brain/\1#" \
    > tools/ml/phase10/p10/$f.ts
done
sed -i "s#from './SawtoothTrace'#from '../../../../app/src/brain/autonomy/SawtoothTrace'#" tools/ml/phase10/p10/Phase10Explore.ts
```
