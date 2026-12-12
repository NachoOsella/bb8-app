# Sourced by both recipes. Leave room for the trainer and cap simultaneous Bun heaps.
cores=$(nproc)
threads=${THREADS:-$((cores >= 16 ? 4 : cores >= 4 ? 2 : 1))}
available=$((cores - threads))
workers=${WORKERS:-$((available > 16 ? 16 : available < 1 ? 1 : available))}
device=${DEVICE:-cpu}
[[ $threads =~ ^[1-9][0-9]*$ && $workers =~ ^[1-9][0-9]*$ ]] || exit 2
export OMP_NUM_THREADS=$threads OPENBLAS_NUM_THREADS=1
unset BB8_TEACHER BB8_PHASE10_OBS
