# Session 2026-12-12 — Phase 10 offline training and frozen missions

## Changes

- PR #11 only: safer doorway targets, more honest completion scoring, connected-room sample
  generation, paired evaluation, and recurrent anchor/resume fixes.
- Selected Map v2 with Phase 9 transfer at frozen wall threshold 0.732. On 100 untouched
  geometry layouts, one-cell wall precision was 91.0%, recall 16.3%. Door/corner/isolated heads
  had zero F1 at 0.5. Weights and reports are offline.
- Coupled GRU ended after 50 iterations on a validation plateau at curriculum stage 2.
  Checkpoint 20 produced 47.5% coverage and 111/120 true simulated returns. Its effect on coverage
  over the deterministic heuristic was uncertain; it made 8.6 more contacts on average and fully
  visited fewer connected layouts (13/48 versus 15/48).
- The planner/motor and occupancy boundaries are unchanged. No Phase 10 weights are in the
  deployed bundle. The experiment remains opt-in; Classic is default.

## Verification

- PyTorch/TypeScript parity and hash checks on both final artifacts and both short pipelines;
  policy checkpoint resume exercised.
- 120 paired nominal missions, four impact-noise settings and a depleted-battery/false-contact
  stress. Corrected stall counting and confirmed all other metrics matched on the two Phase 10
  variants. No device runs or replay recordings.
- See [training record and reproduction](../../docs/26-phase10-training-record.md).

## Decision and next step

ADR-032 stays in force. Keep both models offline. Calibrate real impacts and observe doorway
frontiers with the deterministic baseline before changing the curriculum or training again.
