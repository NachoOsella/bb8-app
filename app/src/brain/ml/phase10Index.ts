// Public pure-TypeScript entry point for Phase 10 ML inference and fail-closed loading.
// Safe to import from brain, runtime, or offline evaluation tools (imports only shared/ and ./ops).

import type { Result } from '../../shared/result';
import {
  checkPhase10Gates,
  checkPhase10TensorShapes,
  decodePhase10Bundle,
  PHASE10_MODEL_FORMAT,
  PHASE10_MODEL_FORMAT_VERSION,
  PHASE10_SUPPORTED_ARCHITECTURES,
  type Phase10Architecture,
  type Phase10GateOptions,
  type Phase10GateStatus,
  type Phase10ModelBundle,
  type Phase10ModelManifest,
  type Phase10TensorSpec,
} from './phase10Bundle';
import {
  createPhase10MapCompleter,
  extractMapV2Channel,
  PHASE10_MAP_V2_TENSORS,
  type Phase10MapCompleterModel,
} from './phase10MapCompleter';
import {
  createPhase10Policy,
  PHASE10_MASKED_LOGIT,
  PHASE10_POLICY_TENSORS,
  type Phase10PolicyModel,
} from './phase10Policy';
import {
  canonicalizePatchTheta,
  createSpatialPolicyState,
  extractSpatialPatchV2,
  loadPhase10SpatialPolicy,
  PHASE10_SPATIAL_POLICY_V2_TENSORS,
  quantizeWorldToCell,
  resetSpatialPolicyState,
  stepPhase10SpatialPolicy,
  type Phase10SpatialPolicyManifest,
  type Phase10SpatialPolicyModel,
  type SpatialOccupancySample,
  type SpatialPatchPose,
  type SpatialPatchSource,
  type SpatialPointEvidence,
  type SpatialPolicyInput,
  type SpatialPolicyState,
  type SpatialPolicyStepResult,
  type SpatialTimedPointEvidence,
} from './phase10SpatialPolicy';

export {
  canonicalizePatchTheta,
  checkPhase10Gates,
  checkPhase10TensorShapes,
  createPhase10MapCompleter,
  createPhase10Policy,
  createSpatialPolicyState,
  decodePhase10Bundle,
  extractMapV2Channel,
  extractSpatialPatchV2,
  loadPhase10SpatialPolicy,
  PHASE10_MAP_V2_TENSORS,
  PHASE10_MASKED_LOGIT,
  PHASE10_MODEL_FORMAT,
  PHASE10_MODEL_FORMAT_VERSION,
  PHASE10_POLICY_TENSORS,
  PHASE10_SPATIAL_POLICY_V2_TENSORS,
  PHASE10_SUPPORTED_ARCHITECTURES,
  quantizeWorldToCell,
  resetSpatialPolicyState,
  stepPhase10SpatialPolicy,
  type Phase10Architecture,
  type Phase10GateOptions,
  type Phase10GateStatus,
  type Phase10MapCompleterModel,
  type Phase10ModelBundle,
  type Phase10ModelManifest,
  type Phase10PolicyModel,
  type Phase10SpatialPolicyManifest,
  type Phase10SpatialPolicyModel,
  type Phase10TensorSpec,
  type SpatialOccupancySample,
  type SpatialPatchPose,
  type SpatialPatchSource,
  type SpatialPointEvidence,
  type SpatialPolicyInput,
  type SpatialPolicyState,
  type SpatialPolicyStepResult,
  type SpatialTimedPointEvidence,
};

/** Decodes, verifies, gate-checks, and constructs a Phase 10 recurrent policy from raw buffers. */
export function loadPhase10Policy(
  manifest: unknown,
  weights: Uint8Array,
  options: Phase10GateOptions = {},
): Result<Phase10PolicyModel, string> {
  const bundle = decodePhase10Bundle(manifest, weights);
  if (!bundle.ok) return bundle;
  return createPhase10Policy(bundle.value, options);
}

/** Decodes, verifies, gate-checks, and constructs a Phase 10 Map Completer v2 from raw buffers. */
export function loadPhase10MapCompleter(
  manifest: unknown,
  weights: Uint8Array,
  options: Phase10GateOptions = {},
): Result<Phase10MapCompleterModel, string> {
  const bundle = decodePhase10Bundle(manifest, weights);
  if (!bundle.ok) return bundle;
  return createPhase10MapCompleter(bundle.value, options);
}
