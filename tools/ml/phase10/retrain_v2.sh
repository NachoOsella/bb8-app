#!/usr/bin/env bash
# Spatial Policy v2 recipe (docs/24-training.md). Run from the repository root.
#   V1_RUN=tools/ml/runs/phase10/<v1-name> tools/ml/phase10/retrain_v2.sh train <name>
#   tools/ml/phase10/retrain_v2.sh resume <name>
#   tools/ml/phase10/retrain_v2.sh test <name>
# The geometry model is reused, never retrained: V1_RUN is a finished retrain.sh run (its map/ and,
# for the paired GRU comparison, policy/), or MAP_DIR (+ optional GRU_DIR) names the artifacts directly.
# Train/validation stay separate from the one-shot frozen test, as in retrain.sh.
# Smoke runs only: TRAIN_ARGS is appended to train_policy.py (later flags win) and VAL_EPISODES
# overrides the 6 validation episodes per stage.
set -euo pipefail
phase=${1:?Expected train, resume or test}
name=${2:?Choose a fresh run name}
[[ $name =~ ^[a-zA-Z0-9_-]+$ ]] || exit 2
out="$PWD/tools/ml/runs/phase10-v2/$name"
py=${PYTHON:-.venv-ml/bin/python}
source tools/ml/phase10/resources.sh
ml=tools/ml/phase10
case "$phase" in
  train)
    map_src=${MAP_DIR:-${V1_RUN:+$V1_RUN/map}}
    [[ -n ${map_src:-} && -s $map_src/weights.bin ]] || { echo 'Set V1_RUN (finished retrain.sh run) or MAP_DIR' >&2; exit 2; }
    gru_src=${GRU_DIR:-${V1_RUN:+$V1_RUN/policy}}
    mkdir -p "$(dirname "$out")"; mkdir "$out"
    cp -r "$map_src" "$out/map"
    if [[ -n ${gru_src:-} && -s $gru_src/weights.bin ]]; then cp -r "$gru_src" "$out/gru"; fi
    ;;
  resume) test -d "$out/map" ;;
  test) test -s "$out/validation.json"; test ! -e "$out/test.json" ;;
  *) echo 'Expected train, resume or test' >&2; exit 2 ;;
esac
export BB8_PHASE10_MAP="$out/map"
unset BB8_TEACHER BB8_PHASE10_OBS

compare() {
  local report=$1
  shift
  local variants=heuristic,spatial-v2 gru=()
  if [[ -d $out/gru ]]; then variants=heuristic,gru,spatial-v2; gru=(--policy "$out/gru"); fi
  bun "$ml/evaluate.ts" --workers "$workers" --spatial-policy "$out/policy" --map "$out/map" "${gru[@]}" \
    --variants "$variants" "$@" --out "$out/$report.json"
  "$py" "$ml/summarize.py" "$out/$report.json" --reference heuristic --out "$out/$report-vs-heuristic.json"
  if [[ -d $out/gru ]]; then
    "$py" "$ml/summarize.py" "$out/$report.json" --reference gru --out "$out/$report-vs-gru.json"
  fi
}

if [[ $phase != test ]]; then
  bun "$ml/check_artifacts.ts" "$out/map"
  if [[ ! -f $out/policy-ready ]]; then
    resume=()
    if [[ -f $out/runs/policy/last.pt || -f $out/runs/policy/bc.pt || -f $out/runs/policy/dagger.pt ]]; then resume=(--resume); fi
    read -r -a extra <<< "${TRAIN_ARGS:-}"
    "$py" "$ml/train_policy.py" --policy-version 2 --run-name policy --runs-dir "$out/runs" \
      --workers "$workers" --threads "$threads" --device "$device" --final-lr-ratio 0.25 --stage-val-episodes 24 --bc-episodes 160 --bc-epochs 12 --no-bc-lookahead \
      --dagger-lookahead --dagger-rounds 4 --dagger-episodes-per-round 24 --dagger-epochs 6 \
      --episodes-per-iter 24 --iterations 200 --val-every 5 --val-patience 10 \
      --full-val-episodes-per-stage 6 --model-version 3.0.0 --export-dir "$out/policy" "${resume[@]}" \
      "${extra[@]}"
    bun "$ml/check_artifacts.ts" "$out/map" "$out/policy"
    touch "$out/policy-ready"
  fi
  compare validation --episodes "${VAL_EPISODES:-6}" --seed-start 300
  frozen=({map,policy}/{manifest.json,weights.bin})
  if [[ -d $out/gru ]]; then frozen+=(gru/manifest.json gru/weights.bin); fi
  (cd "$out" && sha256sum "${frozen[@]}" > frozen.sha256)
else
  # New indices disjoint from validation. Only inspect after freezing the pair.
  (cd "$out" && sha256sum --check frozen.sha256)
  compare test --test --episodes 24 --seed-start 400
fi
