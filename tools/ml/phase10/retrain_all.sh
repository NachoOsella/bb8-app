#!/usr/bin/env bash
# Complete train/validation only. Frozen tests remain explicit and separate.
set -euo pipefail
phase=${1:?Expected train or resume}
name=${2:?Choose a fresh run name}
[[ $name =~ ^[a-zA-Z0-9_-]+$ && ( $phase == train || $phase == resume ) ]] || exit 2
ml=tools/ml/phase10
export V1_RUN="$PWD/tools/ml/runs/phase10/$name"
v2="$PWD/tools/ml/runs/phase10-v2/$name"
if [[ $phase == train ]]; then
  [[ ! -e $V1_RUN && ! -e $v2 ]] || { echo 'Choose a fresh name or resume' >&2; exit 2; }
fi
run_recipe() {
  local script=$1 dir=$2
  if [[ -s $dir/frozen.sha256 ]]; then
    (cd "$dir" && sha256sum --check frozen.sha256)
  elif [[ -d $dir ]]; then
    bash "$ml/$script" resume "$name"
  else
    bash "$ml/$script" train "$name"
  fi
}
unset MAP_DIR GRU_DIR
run_recipe retrain.sh "$V1_RUN"
run_recipe retrain_v2.sh "$v2"
"${PYTHON:-.venv-ml/bin/python}" - "$V1_RUN" "$v2" <<'PY'
import json
import sys
from pathlib import Path

v1, v2 = map(Path, sys.argv[1:])
def read(path):
    return json.loads(path.read_text())

summary = {'map': read(v1 / 'runs/map/summary.json')}
for version, folder, variant in [('v1', v1, 'gru'), ('v2', v2, 'spatial-v2')]:
    report = read(folder / 'validation-vs-heuristic.json')
    summary[version] = {
        'training': read(folder / 'runs/policy/summary.json'),
        'validation': report['overall'][variant],
        'vsHeuristic': report['pairedAgainstReference'][variant],
        'threeRoomVsHeuristic': report['pairedThreeRoom'][variant],
    }
summary['v2vsV1'] = read(v2 / 'validation-vs-gru.json')['pairedAgainstReference']['spatial-v2']
out = v2 / 'combined-summary.json'
out.write_text(json.dumps(summary, indent=2, allow_nan=False) + '\n')
print(out)
PY
