#!/usr/bin/env bash
# Run from the repository root. Separate train/validation from the one-shot frozen test.
set -euo pipefail
phase=${1:?Expected train, resume or test}
name=${2:?Choose a fresh run name}
[[ $name =~ ^[a-zA-Z0-9_-]+$ ]] || exit 2
out="$PWD/tools/ml/runs/phase10/$name"
py=${PYTHON:-.venv-ml/bin/python}
source tools/ml/phase10/resources.sh
ml=tools/ml/phase10
old=tools/ml/reports/phase10
export BB8_PHASE10_MAP="$out/map"
unset BB8_TEACHER
case "$phase" in
  train) mkdir -p "$(dirname "$out")"; mkdir "$out" ;;
  resume) test -d "$out" ;;
  test) test -s "$out/validation.json"; test ! -e "$out/test.json" ;;
  *) echo 'Expected train, resume or test' >&2; exit 2 ;;
esac

generate() {
  bun tools/ml/map-completion/generate.ts --split "$1" --layouts "$2" --profile phase10-connected-v2 \
    --out "$out/data" --shard-size 120 --workers "$workers" --resume
}
compare() {
  local report=$1
  shift
  bun "$ml/evaluate.ts" --workers "$workers" --policy "$out/policy" --map "$out/map" --v1 \
    --previous-policy "$old/phase10-policy" --previous-map "$old/map-completer-v2" \
    "$@" --out "$out/$report.json"
  for ref in heuristic previous; do
    "$py" "$ml/summarize.py" "$out/$report.json" --reference "$ref" --out "$out/$report-vs-$ref.json"
  done
}

if [[ $phase != test ]]; then
  generate train "0:${TRAIN_LAYOUTS:-480}"
  generate val "0:${VAL_LAYOUTS:-104}"
  # The preflight runs before map export and never reads a stale model.
  env -u BB8_PHASE10_MAP "$py" "$ml/check_training.py" --data-dir "$out/data"
  if [[ ! -f $out/map-ready ]]; then
    resume=()
    if [[ -f $out/runs/map/last.pt ]]; then resume=(--resume last); fi
    "$py" "$ml/train_map_v2.py" --run-name map --runs-dir "$out/runs" --data-dir "$out/data" \
      --device "$device" --loader-workers "${LOADER_WORKERS:-0}" --balanced-heads --epochs "${MAP_EPOCHS:-32}" --threads "$threads" --model-version 2.1.0 --export-dir "$out/map" "${resume[@]}"
    bun "$ml/check_artifacts.ts" "$out/map"
    bun tools/ml/map-completion/evaluate.ts --split val --data "$out/data" --phase10-map "$out/map" \
      --select-threshold --out "$out/geometry-val.json"
    touch "$out/map-ready"
  fi
  if [[ ! -f $out/policy-ready ]]; then
    resume=()
    if [[ -f $out/runs/policy/last.pt || -f $out/runs/policy/bc.pt || -f $out/runs/policy/dagger.pt ]]; then resume=(--resume); fi
    read -r -a extra <<< "${TRAIN_ARGS:-}"
    "$py" "$ml/train_policy.py" --run-name policy --runs-dir "$out/runs" --workers "$workers" \
      --threads "$threads" --device "$device" --final-lr-ratio 0.25 --stage-val-episodes 24 --bc-episodes 160 --bc-epochs 12 --no-bc-lookahead --episodes-per-iter 24 \
      --iterations 200 --val-every 5 --val-patience 10 --full-val-episodes-per-stage 6 \
      --model-version 2.1.0 --export-dir "$out/policy" "${resume[@]}" "${extra[@]}"
    bun "$ml/check_artifacts.ts" "$out/map" "$out/policy"
    touch "$out/policy-ready"
  fi
  compare validation --episodes "${VAL_EPISODES:-6}" --seed-start 300 --ablate map,memory
  (cd "$out" && sha256sum {map,policy}/{manifest.json,weights.bin} geometry-val.json > frozen.sha256)
else
  # New indices disjoint from record 26. Only inspect after freezing the pair.
  (cd "$out" && sha256sum --check frozen.sha256)
  generate test 400:520
  threshold=$("$py" -c 'import json,sys; print(json.load(open(sys.argv[1]))["threshold"]["value"])' "$out/geometry-val.json")
  bun tools/ml/map-completion/evaluate.ts --split test --data "$out/data" --phase10-map "$out/map" \
    --threshold "$threshold" --out "$out/geometry-test.json"
  "$py" "$ml/train_map_v2.py" --evaluate "$out/map" --data-dir "$out/data" --val-split test \
    --threads "$threads" > "$out/geometry-heads-test.json"
  compare test --test --episodes 24 --seed-start 400
fi
