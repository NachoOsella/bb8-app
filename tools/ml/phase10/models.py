"""PyTorch definitions for Phase 10 models (mirror of app/src/brain/ml/phase10*.ts).

Tensor names, shapes, gate order, and operation order are a strict contract with the pure-TypeScript
inference in app/src/brain/ml/phase10Policy.ts and app/src/brain/ml/phase10MapCompleter.ts.
Only change tensor layouts alongside the TypeScript code and a new architecture id.
"""
from __future__ import annotations

import hashlib
import json
import math

import torch
from torch import nn
import torch.nn.functional as F

ACTIONS: tuple[str, ...] = (
    'TracePerimeter',
    'InvestigateOpening',
    'ConfirmCorner',
    'BridgeWallGap',
    'ExploreInterior',
    'InspectObstacle',
    'CloseLoop',
    'RecoverLocalization',
    'ReturnToZone',
    'ReturnHome',
)

GLOBAL_FEATURES: tuple[str, ...] = (
    'elapsed',
    'distance',
    'homeDistance',
    'homeSin',
    'homeCos',
    'returnETA',
    'reserve',
    'confidence',
    'referenceAge',
    'contactConsistency',
    'loopRate',
    'coverageProgress',
    'pendingZones',
    'collisionAge',
    'turnDrift',
    'batteryState',
)

CANDIDATE_SCALAR_FEATURES: tuple[str, ...] = (
    'distance',
    'sinBearing',
    'cosBearing',
    'expectedArea',
    'infoGain',
    'uncertainty',
    'travelTime',
    'expectedContacts',
    'homeCost',
    'attempts',
    'visits',
    'confidence',
    'novelty',
    'heuristicScore',
)

ACTION_COUNT = len(ACTIONS)  # 10
GLOBAL_DIM = len(GLOBAL_FEATURES)  # 16
CANDIDATE_SLOTS = 12
CANDIDATE_DIM = ACTION_COUNT + len(CANDIDATE_SCALAR_FEATURES)  # 24
FEATURE_DIM = GLOBAL_DIM + CANDIDATE_SLOTS * CANDIDATE_DIM  # 304
PRIVILEGED_DIM = 8

POLICY_CAND_EMBED = 32
POLICY_GRU_HIDDEN = 64
POLICY_SCORE_HIDDEN = 32
MASKED_LOGIT = -1e9

POLICY_MODEL_ID = 'phase10-policy'
POLICY_ARCHITECTURE = 'phase10-policy-gru-v1'
POLICY_FEATURE_VERSION = 1
POLICY_ACTION_SET_VERSION = 1

MAP_V2_MODEL_ID = 'map-completer-v2'
MAP_V2_ARCHITECTURE = 'map-completer-v2'
MAP_V2_FEATURE_VERSION = 1
MAP_V2_SIZE = 64
MAP_V2_IN_CHANNELS = 3
MAP_V2_CHANNELS: tuple[str, ...] = (
    'wallProb',
    'wallCos2',
    'wallSin2',
    'cornerProb',
    'openingProb',
    'isolatedObstacleProb',
    'uncertainty',
)
MAP_V2_OUT_CHANNELS = len(MAP_V2_CHANNELS)  # 7


def _encode_candidates_and_pool(
    cand_fc1: nn.Linear,
    features: torch.Tensor,
    mask: torch.Tensor,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
    """Encode [B, 304] features + [B, 12] mask -> globals, cand_emb, cand_mean, cand_max, valid_bool."""
    batch = features.shape[0]
    globals_ = features[:, :GLOBAL_DIM]
    cands = features[:, GLOBAL_DIM:].reshape(batch, CANDIDATE_SLOTS, CANDIDATE_DIM)
    valid = mask > 0.5
    valid_f = valid.to(features.dtype).unsqueeze(-1)
    cand_emb = F.relu(cand_fc1(cands)) * valid_f
    valid_count = valid_f.sum(dim=1).clamp(min=1.0)
    cand_mean = cand_emb.sum(dim=1) / valid_count
    # cand_emb is post-ReLU (>= 0), so -1e9 never wins when at least one candidate is valid.
    masked_for_max = cand_emb.masked_fill(~valid.unsqueeze(-1), MASKED_LOGIT)
    has_valid = valid.any(dim=1, keepdim=True)
    cand_max = torch.where(has_valid, masked_for_max.max(dim=1).values, torch.zeros_like(cand_mean))
    return globals_, cand_emb, cand_mean, cand_max, valid


class Phase10PolicyGRU(nn.Module):
    """Recurrent GRU candidate-scoring policy (architecture 'phase10-policy-gru-v1').

    Inputs per step:
      - features: float32 [B, 304] (16 global features + 12 * 24 candidate features)
      - mask:     float32/uint8/bool [B, 12] (1 = valid candidate, 0 = masked)
      - hidden:   float32 [B, 64] or None (defaults to zeros)
    Outputs:
      - logits:   float32 [B, 12] with invalid candidates set to -1e9
      - next_h:   float32 [B, 64]
    """

    architecture = POLICY_ARCHITECTURE
    feature_version = POLICY_FEATURE_VERSION
    action_set_version = POLICY_ACTION_SET_VERSION
    hidden_size = POLICY_GRU_HIDDEN
    obs_dim = FEATURE_DIM

    def __init__(self) -> None:
        super().__init__()
        ctx_in = GLOBAL_DIM + POLICY_CAND_EMBED * 2  # 80
        score_in = POLICY_CAND_EMBED + POLICY_GRU_HIDDEN  # 96
        self.cand_fc1 = nn.Linear(CANDIDATE_DIM, POLICY_CAND_EMBED)
        self.ctx_fc = nn.Linear(ctx_in, POLICY_GRU_HIDDEN)
        self.gru = nn.GRUCell(POLICY_GRU_HIDDEN, POLICY_GRU_HIDDEN)
        self.score_fc1 = nn.Linear(score_in, POLICY_SCORE_HIDDEN)
        self.score_fc2 = nn.Linear(POLICY_SCORE_HIDDEN, 1)

    def init_hidden(self, batch_size: int, device: torch.device | None = None) -> torch.Tensor:
        return torch.zeros((batch_size, POLICY_GRU_HIDDEN), dtype=torch.float32, device=device)

    def step(
        self,
        features: torch.Tensor,
        mask: torch.Tensor,
        hidden: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        batch = features.shape[0]
        if hidden is None:
            hidden = self.init_hidden(batch, device=features.device)
        globals_, cand_emb, cand_mean, cand_max, valid = _encode_candidates_and_pool(self.cand_fc1, features, mask)
        ctx_in = torch.cat([globals_, cand_mean, cand_max], dim=-1)
        gru_in = F.relu(self.ctx_fc(ctx_in))
        next_h = self.gru(gru_in, hidden)
        h_exp = next_h.unsqueeze(1).expand(-1, CANDIDATE_SLOTS, -1)
        score_in = torch.cat([cand_emb, h_exp], dim=-1)
        raw_logits = self.score_fc2(F.relu(self.score_fc1(score_in))).squeeze(-1)
        logits = raw_logits.masked_fill(~valid, MASKED_LOGIT)
        return logits, next_h

    def forward_sequence(
        self,
        features: torch.Tensor,
        mask: torch.Tensor,
        hidden: torch.Tensor | None = None,
        step_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        """Unroll over [B, T, 304] features and [B, T, 12] masks respecting step_mask [B, T]."""
        batch, seq_len, _ = features.shape
        h = self.init_hidden(batch, device=features.device) if hidden is None else hidden
        outputs: list[torch.Tensor] = []
        for t in range(seq_len):
            logits_t, next_h = self.step(features[:, t], mask[:, t], h)
            if step_mask is not None:
                active = (step_mask[:, t] > 0.5).unsqueeze(-1)
                h = torch.where(active, next_h, h)
            else:
                h = next_h
            outputs.append(logits_t)
        return torch.stack(outputs, dim=1), h

    def export_tensors(self) -> list[tuple[str, torch.Tensor]]:
        """(name, tensor view in TypeScript layout) in weights.bin order."""
        return [
            ('cand_fc1.weight', self.cand_fc1.weight.t()),  # [24, 32]
            ('cand_fc1.bias', self.cand_fc1.bias),          # [32]
            ('ctx_fc.weight', self.ctx_fc.weight.t()),      # [80, 64]
            ('ctx_fc.bias', self.ctx_fc.bias),              # [64]
            ('gru.weight_ih', self.gru.weight_ih.t()),      # [64, 192]
            ('gru.bias_ih', self.gru.bias_ih),              # [192]
            ('gru.weight_hh', self.gru.weight_hh.t()),      # [64, 192]
            ('gru.bias_hh', self.gru.bias_hh),              # [192]
            ('score_fc1.weight', self.score_fc1.weight.t()),  # [96, 32]
            ('score_fc1.bias', self.score_fc1.bias),        # [32]
            ('score_fc2.weight', self.score_fc2.weight.t()),  # [32, 1]
            ('score_fc2.bias', self.score_fc2.bias),        # [1]
        ]


class Phase10AsymmetricCritic(nn.Module):
    """Training-only recurrent asymmetric critic seeing 8 privileged simulator features.

    Never exported to the app artifact. Separate parameters from the actor so value-function
    gradients cannot distort candidate scoring representations.
    """

    hidden_size = POLICY_GRU_HIDDEN

    def __init__(self) -> None:
        super().__init__()
        ctx_in = GLOBAL_DIM + POLICY_CAND_EMBED * 2 + PRIVILEGED_DIM  # 88
        self.cand_fc1 = nn.Linear(CANDIDATE_DIM, POLICY_CAND_EMBED)
        self.ctx_fc = nn.Linear(ctx_in, POLICY_GRU_HIDDEN)
        self.gru = nn.GRUCell(POLICY_GRU_HIDDEN, POLICY_GRU_HIDDEN)
        self.val_fc1 = nn.Linear(POLICY_GRU_HIDDEN, POLICY_GRU_HIDDEN)
        self.val_fc2 = nn.Linear(POLICY_GRU_HIDDEN, 1)

    def init_hidden(self, batch_size: int, device: torch.device | None = None) -> torch.Tensor:
        return torch.zeros((batch_size, POLICY_GRU_HIDDEN), dtype=torch.float32, device=device)

    def step(
        self,
        features: torch.Tensor,
        mask: torch.Tensor,
        privileged: torch.Tensor,
        hidden: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        batch = features.shape[0]
        if hidden is None:
            hidden = self.init_hidden(batch, device=features.device)
        globals_, _cand_emb, cand_mean, cand_max, _valid = _encode_candidates_and_pool(self.cand_fc1, features, mask)
        ctx_in = torch.cat([globals_, cand_mean, cand_max, privileged], dim=-1)
        gru_in = F.relu(self.ctx_fc(ctx_in))
        next_h = self.gru(gru_in, hidden)
        value = self.val_fc2(F.relu(self.val_fc1(next_h))).squeeze(-1)
        return value, next_h

    def forward_sequence(
        self,
        features: torch.Tensor,
        mask: torch.Tensor,
        privileged: torch.Tensor,
        hidden: torch.Tensor | None = None,
        step_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        """Unroll over [B, T, 304], [B, T, 12], [B, T, 8] -> values [B, T], final hidden [B, 64]."""
        batch, seq_len, _ = features.shape
        h = self.init_hidden(batch, device=features.device) if hidden is None else hidden
        values: list[torch.Tensor] = []
        for t in range(seq_len):
            val_t, next_h = self.step(features[:, t], mask[:, t], privileged[:, t], h)
            if step_mask is not None:
                active = (step_mask[:, t] > 0.5).unsqueeze(-1)
                h = torch.where(active, next_h, h)
            else:
                h = next_h
            values.append(val_t)
        return torch.stack(values, dim=1), h


class SepConv(nn.Module):
    """Depthwise 3x3 (pad 1, stride s, bias) -> pointwise 1x1 (bias) -> ReLU."""

    def __init__(self, cin: int, cout: int, stride: int = 1) -> None:
        super().__init__()
        self.dw = nn.Conv2d(cin, cin, 3, stride=stride, padding=1, groups=cin, bias=True)
        self.pw = nn.Conv2d(cin, cout, 1, bias=True)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return F.relu(self.pw(self.dw(x)))


class MapCompleterV2(nn.Module):
    """Multitask Map Completer v2 (architecture 'map-completer-v2').

    forward() accepts NCHW float32 [B, 3, 64, 64] and returns raw logits [B, 7, 64, 64].
    predict_activations() applies the exact channel activations exported to TypeScript:
      0: wallProb (sigmoid), 1: wallCos2 (tanh), 2: wallSin2 (tanh),
      3: cornerProb (sigmoid), 4: openingProb (sigmoid),
      5: isolatedObstacleProb (sigmoid), 6: uncertainty (sigmoid).
    """

    architecture = MAP_V2_ARCHITECTURE
    feature_version = MAP_V2_FEATURE_VERSION

    def __init__(self) -> None:
        super().__init__()
        self.enc0 = nn.ModuleList([SepConv(3, 16), SepConv(16, 16)])
        self.enc1_down, self.enc1 = SepConv(16, 32, 2), nn.ModuleList([SepConv(32, 32)])
        self.enc2_down, self.enc2 = SepConv(32, 48, 2), nn.ModuleList([SepConv(48, 48)])
        self.bott_down, self.bott = SepConv(48, 64, 2), nn.ModuleList([SepConv(64, 64)])
        self.dec2 = nn.ModuleList([SepConv(64 + 48, 48), SepConv(48, 48)])
        self.dec1 = nn.ModuleList([SepConv(48 + 32, 32), SepConv(32, 32)])
        self.dec0 = nn.ModuleList([SepConv(32 + 16, 16), SepConv(16, 16)])
        self.head_refine = SepConv(16, 16)
        self.head = nn.Conv2d(16, MAP_V2_OUT_CHANNELS, 1, bias=True)

    @staticmethod
    def _run(blocks: nn.ModuleList, x: torch.Tensor) -> torch.Tensor:
        for block in blocks:
            x = block(x)
        return x

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        e0 = self._run(self.enc0, x)
        e1 = self._run(self.enc1, self.enc1_down(e0))
        e2 = self._run(self.enc2, self.enc2_down(e1))
        b = self._run(self.bott, self.bott_down(e2))
        up = lambda t: F.interpolate(t, scale_factor=2, mode='nearest')
        d2 = self._run(self.dec2, torch.cat([up(b), e2], dim=1))
        d1 = self._run(self.dec1, torch.cat([up(d2), e1], dim=1))
        d0 = self._run(self.dec0, torch.cat([up(d1), e0], dim=1))
        return self.head(self.head_refine(d0))

    @staticmethod
    def predict_activations(logits: torch.Tensor) -> torch.Tensor:
        """Apply channel activations on NCHW [B, 7, H, W] raw logits."""
        out = torch.empty_like(logits)
        out[:, 0] = torch.sigmoid(logits[:, 0])
        out[:, 1] = torch.tanh(logits[:, 1])
        out[:, 2] = torch.tanh(logits[:, 2])
        out[:, 3] = torch.sigmoid(logits[:, 3])
        out[:, 4] = torch.sigmoid(logits[:, 4])
        out[:, 5] = torch.sigmoid(logits[:, 5])
        out[:, 6] = torch.sigmoid(logits[:, 6])
        return out

    def export_tensors(self) -> list[tuple[str, torch.Tensor]]:
        """(name, tensor view in TypeScript layout) in weights.bin order."""
        out: list[tuple[str, torch.Tensor]] = []

        def sep(prefix: str, m: SepConv) -> None:
            out.append((f'{prefix}.dw.weight', m.dw.weight.permute(2, 3, 0, 1)))  # [C,1,3,3] -> [3,3,C,1]
            out.append((f'{prefix}.dw.bias', m.dw.bias))
            out.append((f'{prefix}.pw.weight', m.pw.weight.permute(2, 3, 1, 0)))  # [O,I,1,1] -> [1,1,I,O]
            out.append((f'{prefix}.pw.bias', m.pw.bias))

        for i, m in enumerate(self.enc0):
            sep(f'enc0.{i}', m)
        for stage in ('enc1', 'enc2', 'bott'):
            sep(f'{stage}.down', getattr(self, f'{stage}_down'))
            for i, m in enumerate(getattr(self, stage)):
                sep(f'{stage}.{i}', m)
        for stage in ('dec2', 'dec1', 'dec0'):
            for i, m in enumerate(getattr(self, stage)):
                sep(f'{stage}.{i}', m)
        sep('head_refine', self.head_refine)
        out.append(('head.weight', self.head.weight.permute(2, 3, 1, 0)))  # [7,16,1,1] -> [1,1,16,7]
        out.append(('head.bias', self.head.bias))
        return out


# ---------------------------------------------------------------------------------------------
# Phase 12A / Spatial Policy v2 contract, ablations (L1, M1, S1/G1), and PrivilegedCriticV2.
# Exact layer-for-layer mirror of app/src/shared/phase10.ts & app/src/brain/ml/phase10SpatialPolicy.ts.

SPATIAL_V2_VERSION = 2
SPATIAL_GRID_SIZE = 32
SPATIAL_CHANNELS = 8
SPATIAL_CELL_M = 0.10
SPATIAL_PATCH_LEN = SPATIAL_GRID_SIZE * SPATIAL_GRID_SIZE * SPATIAL_CHANNELS  # 8192
SPATIAL_PATCH_CHANNELS: tuple[str, ...] = (
    'observedOccupied',
    'observedFree',
    'unknownOrOutOfCrop',
    'visitRecency',
    'trustedTrail',
    'openingSupport',
    'repeatContactsFailures',
    'reliableReferences',
)

GRAPH_NEIGHBORS = 4
GRAPH_NEIGHBOR_FEATURES: tuple[str, ...] = (
    'costM',
    'sinBearing',
    'cosBearing',
    'utility',
    'unexploredBehind',
    'traversableConfidence',
    'failureCount',
    'etaLog',
)
GRAPH_NEIGHBOR_DIM = len(GRAPH_NEIGHBOR_FEATURES)  # 8

GRAPH_SUMMARY_FEATURES: tuple[str, ...] = (
    'distantPendingZones',
    'distantPendingWork',
    'minDistantReturnEtaLog',
    'graphConnectivity',
)
GRAPH_SUMMARY_DIM = len(GRAPH_SUMMARY_FEATURES)  # 4

CANDIDATE_SCALAR_FEATURES_V2: tuple[str, ...] = (
    'radialDistance',
    'routeLength',
    'routeCost',
    'turnCount',
    'sinBearing',
    'cosBearing',
    'expectedArea',
    'infoGain',
    'segmentUncertainty',
    'etaLog',
    'etaSaturated',
    'etaUncertain',
    'returnRisk',
    'pendingWorkBehind',
    'sideFailures',
    'uncertaintyReduction',
    'attempts',
    'visits',
    'confidence',
    'novelty',
    'heuristicScore',
    'evidenceSupport',
)
CANDIDATE_V2_DIM = ACTION_COUNT + len(CANDIDATE_SCALAR_FEATURES_V2)  # 32

SPATIAL_V2_MAX_WEIGHT_BYTES = 500_000
SPATIAL_POLICY_V2_MODEL_ID = 'phase10-spatial-policy-v2'
SPATIAL_POLICY_V2_ARCHITECTURE = 'phase10-spatial-policy-v2'
SPATIAL_POLICY_V2_FEATURE_VERSION = SPATIAL_V2_VERSION
SPATIAL_POLICY_V2_ACTION_SET_VERSION = SPATIAL_V2_VERSION

SPATIAL_CONV0_OUT = 12
SPATIAL_SEP1_OUT = 16
SPATIAL_SEP2_OUT = 24
SPATIAL_QUAD_DIM = 4 * SPATIAL_SEP2_OUT  # 96
SPATIAL_EMBED_DIM = 32
SPATIAL_CAND_EMBED_DIM = 32
SPATIAL_GRAPH_EMBED_DIM = 16
SPATIAL_GRU_HIDDEN_DIM = 64
SPATIAL_SCORE_HIDDEN_DIM = 32
SPATIAL_CTX_IN = (
    GLOBAL_DIM
    + SPATIAL_EMBED_DIM
    + SPATIAL_CAND_EMBED_DIM * 2
    + SPATIAL_GRAPH_EMBED_DIM
    + GRAPH_SUMMARY_DIM
)  # 132
SPATIAL_SCORE_IN = SPATIAL_CAND_EMBED_DIM + SPATIAL_GRU_HIDDEN_DIM + SPATIAL_EMBED_DIM  # 128

LINEAR_POLICY_ARCHITECTURE = 'phase10-linear-policy-l1'
MLP_POLICY_ARCHITECTURE = 'phase10-mlp-policy-m1'


def encode_log_eta(eta_s: float, t_max_s: float = 180.0) -> float:
    """Log-compress ETA in seconds to [0, 1], matching encodeLogEta in app/src/shared/phase10.ts."""
    if not math.isfinite(eta_s):
        return 0.0 if eta_s == float('-inf') else 1.0
    if not math.isfinite(t_max_s) or t_max_s <= 0.0:
        return 1.0 if eta_s > 0.0 else 0.0
    ratio = math.log1p(max(0.0, eta_s)) / math.log1p(t_max_s)
    return min(1.0, max(0.0, ratio))


def quantize_world_to_cell(coord_m: float, cell_m: float) -> int:
    """World-to-cell quantization matching quantizeWorldToCell in app/src/brain/ml/phase10SpatialPolicy.ts."""
    idx = math.floor(coord_m / cell_m + 1e-9)
    return 0 if idx == 0 else int(idx)


def spatial_v2_preprocessing_hash() -> str:
    """Deterministic SHA-256 hash of the v2 spatial/candidate/graph feature schema."""
    contract = {
        'version': SPATIAL_V2_VERSION,
        'gridSize': SPATIAL_GRID_SIZE,
        'cellM': SPATIAL_CELL_M,
        'spatialChannels': list(SPATIAL_PATCH_CHANNELS),
        'globalFeatures': list(GLOBAL_FEATURES),
        'actions': list(ACTIONS),
        'candidateScalarFeaturesV2': list(CANDIDATE_SCALAR_FEATURES_V2),
        'graphNeighbors': GRAPH_NEIGHBORS,
        'graphNeighborFeatures': list(GRAPH_NEIGHBOR_FEATURES),
        'graphSummaryFeatures': list(GRAPH_SUMMARY_FEATURES),
    }
    raw = json.dumps(contract, separators=(',', ':'), sort_keys=True).encode('utf-8')
    return hashlib.sha256(raw).hexdigest()


def _to_nchw_patch(spatial_patch: torch.Tensor) -> torch.Tensor:
    """Accept either NCHW [B, 8, 32, 32] or NHWC [B, 32, 32, 8] and return contiguous NCHW."""
    if spatial_patch.ndim != 4:
        raise ValueError(f'expected 4D spatial_patch, got shape {tuple(spatial_patch.shape)}')
    if spatial_patch.shape[1] == SPATIAL_CHANNELS and spatial_patch.shape[2] == SPATIAL_GRID_SIZE and spatial_patch.shape[3] == SPATIAL_GRID_SIZE:
        return spatial_patch
    if spatial_patch.shape[1] == SPATIAL_GRID_SIZE and spatial_patch.shape[2] == SPATIAL_GRID_SIZE and spatial_patch.shape[3] == SPATIAL_CHANNELS:
        return spatial_patch.permute(0, 3, 1, 2).contiguous()
    raise ValueError(
        f'spatial_patch shape {tuple(spatial_patch.shape)} must be '
        f'[B, {SPATIAL_CHANNELS}, {SPATIAL_GRID_SIZE}, {SPATIAL_GRID_SIZE}] or '
        f'[B, {SPATIAL_GRID_SIZE}, {SPATIAL_GRID_SIZE}, {SPATIAL_CHANNELS}]'
    )


def _encode_candidates_v2_and_pool(
    cand_fc1: nn.Linear,
    cand_fc2: nn.Linear,
    candidate_features: torch.Tensor,
    candidate_mask: torch.Tensor,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
    """Shared 2-layer candidate MLP over [B, 12, D] + masked mean & masked max aggregation."""
    valid = candidate_mask > 0.5
    valid_f = valid.to(candidate_features.dtype).unsqueeze(-1)
    h1 = F.relu(cand_fc1(candidate_features))
    cand_emb = F.relu(cand_fc2(h1)) * valid_f
    valid_count = valid_f.sum(dim=1).clamp(min=1.0)
    cand_mean = cand_emb.sum(dim=1) / valid_count
    masked_for_max = cand_emb.masked_fill(~valid.unsqueeze(-1), MASKED_LOGIT)
    has_valid = valid.any(dim=1, keepdim=True)
    cand_max = torch.where(has_valid, masked_for_max.max(dim=1).values, torch.zeros_like(cand_mean))
    return cand_emb, cand_mean, cand_max, valid


def _encode_graph_neighbors_and_pool(
    graph_fc1: nn.Linear,
    graph_fc2: nn.Linear,
    graph_neighbors: torch.Tensor,
    graph_mask: torch.Tensor,
) -> torch.Tensor:
    """Shared 2-layer graph-neighbor MLP over [B, 4, 8] -> masked mean [B, 16] (0 when no neighbors)."""
    valid = graph_mask > 0.5
    valid_f = valid.to(graph_neighbors.dtype).unsqueeze(-1)
    h1 = F.relu(graph_fc1(graph_neighbors))
    graph_emb = F.relu(graph_fc2(h1)) * valid_f
    valid_count = valid_f.sum(dim=1)
    has_valid = valid_count > 0.5
    safe_denom = valid_count.clamp(min=1.0)
    return torch.where(has_valid, graph_emb.sum(dim=1) / safe_denom, torch.zeros_like(graph_emb[:, 0]))


class LinearPolicyNet(nn.Module):
    """Ablation L1 (Section 9.2): permutation-equivariant linear model over candidate features and
    centered pairwise differences relative to the masked candidate set mean.

    Tests whether recalibrating linear weights over candidate features suffices before adding
    non-linear MLP, recurrent memory, spatial context, or graph neighbors.
    """

    architecture = LINEAR_POLICY_ARCHITECTURE
    feature_version = SPATIAL_V2_VERSION
    action_set_version = SPATIAL_POLICY_V2_ACTION_SET_VERSION
    hidden_size = 0

    def __init__(self, candidate_dim: int = CANDIDATE_V2_DIM) -> None:
        super().__init__()
        self.candidate_dim = int(candidate_dim)
        self.cand_linear = nn.Linear(self.candidate_dim, 1, bias=True)
        self.diff_linear = nn.Linear(self.candidate_dim, 1, bias=False)

    def init_hidden(self, batch_size: int, device: torch.device | None = None) -> torch.Tensor:
        return torch.zeros((batch_size, 1), dtype=torch.float32, device=device)

    def step(
        self,
        candidate_features: torch.Tensor,
        candidate_mask: torch.Tensor,
        hidden: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        batch = candidate_features.shape[0]
        next_h = self.init_hidden(batch, device=candidate_features.device) if hidden is None else hidden
        valid = candidate_mask > 0.5
        valid_f = valid.to(candidate_features.dtype).unsqueeze(-1)
        valid_count = valid_f.sum(dim=1, keepdim=True).clamp(min=1.0)
        cand_mean = (candidate_features * valid_f).sum(dim=1, keepdim=True) / valid_count
        diff = (candidate_features - cand_mean) * valid_f
        raw_logits = (self.cand_linear(candidate_features) + self.diff_linear(diff)).squeeze(-1)
        logits = raw_logits.masked_fill(~valid, MASKED_LOGIT)
        return logits, next_h

    def forward_sequence(
        self,
        candidate_features: torch.Tensor,
        candidate_mask: torch.Tensor,
        hidden: torch.Tensor | None = None,
        step_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        del step_mask
        batch, seq_len, slots, dim = candidate_features.shape
        flat_c = candidate_features.reshape(batch * seq_len, slots, dim)
        flat_m = candidate_mask.reshape(batch * seq_len, slots)
        flat_logits, _ = self.step(flat_c, flat_m)
        h = self.init_hidden(batch, device=candidate_features.device) if hidden is None else hidden
        return flat_logits.reshape(batch, seq_len, slots), h


class MlpPolicyNet(nn.Module):
    """Ablation M1 (Section 9.2): memoryless shared candidate MLP with masked set aggregation.

    Tests whether non-linear per-candidate scoring + global/set context reaches strong performance
    without recurrent memory (unlike R0 which only resets a GRU trained with memory).
    """

    architecture = MLP_POLICY_ARCHITECTURE
    feature_version = SPATIAL_V2_VERSION
    action_set_version = SPATIAL_POLICY_V2_ACTION_SET_VERSION
    hidden_size = 0

    def __init__(self, candidate_dim: int = CANDIDATE_V2_DIM) -> None:
        super().__init__()
        self.candidate_dim = int(candidate_dim)
        ctx_in = GLOBAL_DIM + SPATIAL_CAND_EMBED_DIM * 2  # 80
        score_in = SPATIAL_CAND_EMBED_DIM + SPATIAL_GRU_HIDDEN_DIM  # 96
        self.cand_fc1 = nn.Linear(self.candidate_dim, SPATIAL_CAND_EMBED_DIM)
        self.cand_fc2 = nn.Linear(SPATIAL_CAND_EMBED_DIM, SPATIAL_CAND_EMBED_DIM)
        self.ctx_fc = nn.Linear(ctx_in, SPATIAL_GRU_HIDDEN_DIM)
        self.score_fc1 = nn.Linear(score_in, SPATIAL_SCORE_HIDDEN_DIM)
        self.score_fc2 = nn.Linear(SPATIAL_SCORE_HIDDEN_DIM, 1)

    def init_hidden(self, batch_size: int, device: torch.device | None = None) -> torch.Tensor:
        return torch.zeros((batch_size, 1), dtype=torch.float32, device=device)

    def step(
        self,
        global_features: torch.Tensor,
        candidate_features: torch.Tensor,
        candidate_mask: torch.Tensor,
        hidden: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        batch = global_features.shape[0]
        next_h = self.init_hidden(batch, device=global_features.device) if hidden is None else hidden
        cand_emb, cand_mean, cand_max, valid = _encode_candidates_v2_and_pool(
            self.cand_fc1, self.cand_fc2, candidate_features, candidate_mask
        )
        ctx = F.relu(self.ctx_fc(torch.cat([global_features, cand_mean, cand_max], dim=-1)))
        ctx_exp = ctx.unsqueeze(1).expand(-1, CANDIDATE_SLOTS, -1)
        score_in = torch.cat([cand_emb, ctx_exp], dim=-1)
        raw_logits = self.score_fc2(F.relu(self.score_fc1(score_in))).squeeze(-1)
        logits = raw_logits.masked_fill(~valid, MASKED_LOGIT)
        return logits, next_h

    def forward_sequence(
        self,
        global_features: torch.Tensor,
        candidate_features: torch.Tensor,
        candidate_mask: torch.Tensor,
        hidden: torch.Tensor | None = None,
        step_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        del step_mask
        batch, seq_len, slots, dim = candidate_features.shape
        flat_g = global_features.reshape(batch * seq_len, GLOBAL_DIM)
        flat_c = candidate_features.reshape(batch * seq_len, slots, dim)
        flat_m = candidate_mask.reshape(batch * seq_len, slots)
        flat_logits, _ = self.step(flat_g, flat_c, flat_m)
        h = self.init_hidden(batch, device=global_features.device) if hidden is None else hidden
        return flat_logits.reshape(batch, seq_len, slots), h


class SpatialPolicyNetV2(nn.Module):
    """Phase 12A compact hybrid spatial + candidate-set + graph-neighbor recurrent policy (S1/G1).

    Exact layer-for-layer PyTorch mirror of app/src/brain/ml/phase10SpatialPolicy.ts:
      - Spatial encoder on 32x32x8: Conv3x3 (8->12, s2) + ReLU -> SepConv (12->16, s2)
        -> SepConv (16->24, s2) -> 2x2 quadrant avg-pool (96, NHWC order) -> Linear(96->32) + ReLU.
      - Shared 2-layer candidate MLP (32->32->32) + masked mean & masked max aggregation.
      - Shared 2-layer graph-neighbor MLP (8->16->16) over 4 masked neighbors -> masked mean + 4 summary.
      - GRUCell(64) combining global(16) + spatial(32) + candMean(32) + candMax(32) + graphMean(16) + summary(4).
      - Shared per-candidate scoring head on [candEmb(32), next_h(64), spatialEmb(32)] -> 1 logit/slot.

    Set `use_graph=False` for the S1 ablation (zeroes graph inputs while keeping the identical schema).
    45,037 Float32 parameters = 180,148 bytes (well under the 500 KB budget).
    """

    architecture = SPATIAL_POLICY_V2_ARCHITECTURE
    feature_version = SPATIAL_POLICY_V2_FEATURE_VERSION
    action_set_version = SPATIAL_POLICY_V2_ACTION_SET_VERSION
    hidden_size = SPATIAL_GRU_HIDDEN_DIM

    def __init__(self, *, use_graph: bool = True) -> None:
        super().__init__()
        self.use_graph = bool(use_graph)
        self.spatial_conv0 = nn.Conv2d(SPATIAL_CHANNELS, SPATIAL_CONV0_OUT, kernel_size=3, stride=2, padding=1, bias=True)
        self.spatial_sep1 = SepConv(SPATIAL_CONV0_OUT, SPATIAL_SEP1_OUT, stride=2)
        self.spatial_sep2 = SepConv(SPATIAL_SEP1_OUT, SPATIAL_SEP2_OUT, stride=2)
        self.spatial_fc = nn.Linear(SPATIAL_QUAD_DIM, SPATIAL_EMBED_DIM)

        self.cand_fc1 = nn.Linear(CANDIDATE_V2_DIM, SPATIAL_CAND_EMBED_DIM)
        self.cand_fc2 = nn.Linear(SPATIAL_CAND_EMBED_DIM, SPATIAL_CAND_EMBED_DIM)

        self.graph_fc1 = nn.Linear(GRAPH_NEIGHBOR_DIM, SPATIAL_GRAPH_EMBED_DIM)
        self.graph_fc2 = nn.Linear(SPATIAL_GRAPH_EMBED_DIM, SPATIAL_GRAPH_EMBED_DIM)

        self.ctx_fc = nn.Linear(SPATIAL_CTX_IN, SPATIAL_GRU_HIDDEN_DIM)
        self.gru = nn.GRUCell(SPATIAL_GRU_HIDDEN_DIM, SPATIAL_GRU_HIDDEN_DIM)

        self.score_fc1 = nn.Linear(SPATIAL_SCORE_IN, SPATIAL_SCORE_HIDDEN_DIM)
        self.score_fc2 = nn.Linear(SPATIAL_SCORE_HIDDEN_DIM, 1)

    def init_hidden(self, batch_size: int, device: torch.device | None = None) -> torch.Tensor:
        return torch.zeros((batch_size, SPATIAL_GRU_HIDDEN_DIM), dtype=torch.float32, device=device)

    def encode_spatial(self, spatial_patch: torch.Tensor) -> torch.Tensor:
        x = _to_nchw_patch(spatial_patch)
        x = F.relu(self.spatial_conv0(x))
        x = self.spatial_sep1(x)
        x = self.spatial_sep2(x)
        quad = F.avg_pool2d(x, kernel_size=2, stride=2)  # [B, 24, 2, 2]
        quad_nhwc = quad.permute(0, 2, 3, 1).reshape(x.shape[0], SPATIAL_QUAD_DIM)
        return F.relu(self.spatial_fc(quad_nhwc))

    def step(
        self,
        spatial_patch: torch.Tensor,
        global_features: torch.Tensor,
        candidate_features: torch.Tensor,
        candidate_mask: torch.Tensor,
        graph_neighbors: torch.Tensor,
        graph_mask: torch.Tensor,
        graph_summary: torch.Tensor,
        hidden: torch.Tensor | None = None,
        *, embedding: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        batch = global_features.shape[0]
        if hidden is None:
            hidden = self.init_hidden(batch, device=global_features.device)
        spatial_emb = self.encode_spatial(spatial_patch) if embedding is None else embedding
        cand_emb, cand_mean, cand_max, valid = _encode_candidates_v2_and_pool(
            self.cand_fc1, self.cand_fc2, candidate_features, candidate_mask
        )
        if self.use_graph:
            graph_mean = _encode_graph_neighbors_and_pool(
                self.graph_fc1, self.graph_fc2, graph_neighbors, graph_mask
            )
            g_summary = graph_summary
        else:
            graph_mean = torch.zeros((batch, SPATIAL_GRAPH_EMBED_DIM), dtype=global_features.dtype, device=global_features.device)
            g_summary = torch.zeros_like(graph_summary)

        ctx_in = torch.cat([global_features, spatial_emb, cand_mean, cand_max, graph_mean, g_summary], dim=-1)
        gru_in = F.relu(self.ctx_fc(ctx_in))
        next_h = self.gru(gru_in, hidden)

        h_exp = next_h.unsqueeze(1).expand(-1, CANDIDATE_SLOTS, -1)
        sp_exp = spatial_emb.unsqueeze(1).expand(-1, CANDIDATE_SLOTS, -1)
        score_in = torch.cat([cand_emb, h_exp, sp_exp], dim=-1)
        raw_logits = self.score_fc2(F.relu(self.score_fc1(score_in))).squeeze(-1)
        logits = raw_logits.masked_fill(~valid, MASKED_LOGIT)
        return logits, next_h

    def forward_sequence(
        self,
        spatial_patch: torch.Tensor,
        global_features: torch.Tensor,
        candidate_features: torch.Tensor,
        candidate_mask: torch.Tensor,
        graph_neighbors: torch.Tensor,
        graph_mask: torch.Tensor,
        graph_summary: torch.Tensor,
        hidden: torch.Tensor | None = None,
        step_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        """Unroll over [B, T, ...] sequences while freezing hidden state on padded steps (step_mask==0)."""
        batch, seq_len = global_features.shape[0], global_features.shape[1]
        h = self.init_hidden(batch, device=global_features.device) if hidden is None else hidden
        outputs: list[torch.Tensor] = []
        for t in range(seq_len):
            logits_t, next_h = self.step(
                spatial_patch[:, t],
                global_features[:, t],
                candidate_features[:, t],
                candidate_mask[:, t],
                graph_neighbors[:, t],
                graph_mask[:, t],
                graph_summary[:, t],
                h,
            )
            if step_mask is not None:
                active = (step_mask[:, t] > 0.5).unsqueeze(-1)
                h = torch.where(active, next_h, h)
            else:
                h = next_h
            outputs.append(logits_t)
        return torch.stack(outputs, dim=1), h

    def export_tensors(self) -> list[tuple[str, torch.Tensor]]:
        """(name, tensor view in TypeScript NHWC / [in, out] layout) matching phase10SpatialPolicy.ts."""
        return [
            ('spatial_conv0.weight', self.spatial_conv0.weight.permute(2, 3, 1, 0)),      # [3, 3, 8, 12]
            ('spatial_conv0.bias', self.spatial_conv0.bias),                              # [12]
            ('spatial_sep1.dw.weight', self.spatial_sep1.dw.weight.permute(2, 3, 0, 1)),  # [3, 3, 12, 1]
            ('spatial_sep1.dw.bias', self.spatial_sep1.dw.bias),                          # [12]
            ('spatial_sep1.pw.weight', self.spatial_sep1.pw.weight.permute(2, 3, 1, 0)),  # [1, 1, 12, 16]
            ('spatial_sep1.pw.bias', self.spatial_sep1.pw.bias),                          # [16]
            ('spatial_sep2.dw.weight', self.spatial_sep2.dw.weight.permute(2, 3, 0, 1)),  # [3, 3, 16, 1]
            ('spatial_sep2.dw.bias', self.spatial_sep2.dw.bias),                          # [16]
            ('spatial_sep2.pw.weight', self.spatial_sep2.pw.weight.permute(2, 3, 1, 0)),  # [1, 1, 16, 24]
            ('spatial_sep2.pw.bias', self.spatial_sep2.pw.bias),                          # [24]
            ('spatial_fc.weight', self.spatial_fc.weight.t()),                            # [96, 32]
            ('spatial_fc.bias', self.spatial_fc.bias),                                    # [32]
            ('cand_fc1.weight', self.cand_fc1.weight.t()),                                # [32, 32]
            ('cand_fc1.bias', self.cand_fc1.bias),                                        # [32]
            ('cand_fc2.weight', self.cand_fc2.weight.t()),                                # [32, 32]
            ('cand_fc2.bias', self.cand_fc2.bias),                                        # [32]
            ('graph_fc1.weight', self.graph_fc1.weight.t()),                              # [8, 16]
            ('graph_fc1.bias', self.graph_fc1.bias),                                      # [16]
            ('graph_fc2.weight', self.graph_fc2.weight.t()),                              # [16, 16]
            ('graph_fc2.bias', self.graph_fc2.bias),                                      # [16]
            ('ctx_fc.weight', self.ctx_fc.weight.t()),                                    # [132, 64]
            ('ctx_fc.bias', self.ctx_fc.bias),                                            # [64]
            ('gru.weight_ih', self.gru.weight_ih.t()),                                    # [64, 192]
            ('gru.bias_ih', self.gru.bias_ih),                                            # [192]
            ('gru.weight_hh', self.gru.weight_hh.t()),                                    # [64, 192]
            ('gru.bias_hh', self.gru.bias_hh),                                            # [192]
            ('score_fc1.weight', self.score_fc1.weight.t()),                              # [128, 32]
            ('score_fc1.bias', self.score_fc1.bias),                                      # [32]
            ('score_fc2.weight', self.score_fc2.weight.t()),                              # [32, 1]
            ('score_fc2.bias', self.score_fc2.bias),                                      # [1]
        ]


class PrivilegedCriticV2(nn.Module):
    """Training-only recurrent asymmetric critic for Phase 12A Spatial Policy v2 (Section 9.5).

    Strictly separate from SpatialPolicyNetV2: owns its own spatial, candidate, graph, and
    privileged encoders with ZERO shared parameters or normalizers with the actor. Privileged
    simulator truth enters ONLY this critic and is never exported to app artifacts.
    """

    hidden_size = SPATIAL_GRU_HIDDEN_DIM

    def __init__(self, privileged_dim: int = PRIVILEGED_DIM) -> None:
        super().__init__()
        self.privileged_dim = int(privileged_dim)
        self.spatial_conv0 = nn.Conv2d(SPATIAL_CHANNELS, SPATIAL_CONV0_OUT, kernel_size=3, stride=2, padding=1, bias=True)
        self.spatial_sep1 = SepConv(SPATIAL_CONV0_OUT, SPATIAL_SEP1_OUT, stride=2)
        self.spatial_sep2 = SepConv(SPATIAL_SEP1_OUT, SPATIAL_SEP2_OUT, stride=2)
        self.spatial_fc = nn.Linear(SPATIAL_QUAD_DIM, SPATIAL_EMBED_DIM)

        self.cand_fc1 = nn.Linear(CANDIDATE_V2_DIM, SPATIAL_CAND_EMBED_DIM)
        self.cand_fc2 = nn.Linear(SPATIAL_CAND_EMBED_DIM, SPATIAL_CAND_EMBED_DIM)

        self.graph_fc1 = nn.Linear(GRAPH_NEIGHBOR_DIM, SPATIAL_GRAPH_EMBED_DIM)
        self.graph_fc2 = nn.Linear(SPATIAL_GRAPH_EMBED_DIM, SPATIAL_GRAPH_EMBED_DIM)

        self.priv_fc = nn.Linear(self.privileged_dim, 16)
        self.ctx_fc = nn.Linear(SPATIAL_CTX_IN + 16, SPATIAL_GRU_HIDDEN_DIM)
        self.gru = nn.GRUCell(SPATIAL_GRU_HIDDEN_DIM, SPATIAL_GRU_HIDDEN_DIM)

        self.val_fc1 = nn.Linear(SPATIAL_GRU_HIDDEN_DIM, SPATIAL_GRU_HIDDEN_DIM)
        self.val_fc2 = nn.Linear(SPATIAL_GRU_HIDDEN_DIM, 1)

    def init_hidden(self, batch_size: int, device: torch.device | None = None) -> torch.Tensor:
        return torch.zeros((batch_size, SPATIAL_GRU_HIDDEN_DIM), dtype=torch.float32, device=device)

    def encode_spatial(self, spatial_patch: torch.Tensor) -> torch.Tensor:
        x = _to_nchw_patch(spatial_patch)
        x = self.spatial_sep2(self.spatial_sep1(F.relu(self.spatial_conv0(x))))
        quad = F.avg_pool2d(x, kernel_size=2, stride=2).permute(0, 2, 3, 1).reshape(x.shape[0], SPATIAL_QUAD_DIM)
        return F.relu(self.spatial_fc(quad))

    def step(
        self,
        spatial_patch: torch.Tensor,
        global_features: torch.Tensor,
        candidate_features: torch.Tensor,
        candidate_mask: torch.Tensor,
        graph_neighbors: torch.Tensor,
        graph_mask: torch.Tensor,
        graph_summary: torch.Tensor,
        privileged: torch.Tensor,
        hidden: torch.Tensor | None = None,
        *, embedding: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        batch = global_features.shape[0]
        if hidden is None:
            hidden = self.init_hidden(batch, device=global_features.device)
        spatial_emb = self.encode_spatial(spatial_patch) if embedding is None else embedding
        _cand_emb, cand_mean, cand_max, _valid = _encode_candidates_v2_and_pool(
            self.cand_fc1, self.cand_fc2, candidate_features, candidate_mask
        )
        graph_mean = _encode_graph_neighbors_and_pool(
            self.graph_fc1, self.graph_fc2, graph_neighbors, graph_mask
        )
        priv_emb = F.relu(self.priv_fc(privileged))
        ctx_in = torch.cat(
            [global_features, spatial_emb, cand_mean, cand_max, graph_mean, graph_summary, priv_emb],
            dim=-1,
        )
        gru_in = F.relu(self.ctx_fc(ctx_in))
        next_h = self.gru(gru_in, hidden)
        value = self.val_fc2(F.relu(self.val_fc1(next_h))).squeeze(-1)
        return value, next_h

    def forward_sequence(
        self,
        spatial_patch: torch.Tensor,
        global_features: torch.Tensor,
        candidate_features: torch.Tensor,
        candidate_mask: torch.Tensor,
        graph_neighbors: torch.Tensor,
        graph_mask: torch.Tensor,
        graph_summary: torch.Tensor,
        privileged: torch.Tensor,
        hidden: torch.Tensor | None = None,
        step_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        batch, seq_len = global_features.shape[0], global_features.shape[1]
        h = self.init_hidden(batch, device=global_features.device) if hidden is None else hidden
        values: list[torch.Tensor] = []
        for t in range(seq_len):
            val_t, next_h = self.step(
                spatial_patch[:, t],
                global_features[:, t],
                candidate_features[:, t],
                candidate_mask[:, t],
                graph_neighbors[:, t],
                graph_mask[:, t],
                graph_summary[:, t],
                privileged[:, t],
                h,
            )
            if step_mask is not None:
                active = (step_mask[:, t] > 0.5).unsqueeze(-1)
                h = torch.where(active, next_h, h)
            else:
                h = next_h
            values.append(val_t)
        return torch.stack(values, dim=1), h


# ---------------------------------------------------------------------------------------------
# Packed v2 observations for training (SPATIAL_V2_PACKED_LAYOUT in
# app/src/brain/autonomy/spatialObservationV2.ts). The bridge sends one flat float32 vector per
# decision; these adapters give the v2 actor and critic the v1 trainer interface
# (`step(obs, mask, h)`, `forward_sequence(obs, mask, h0, step_mask)`) so BC, DAgger and PPO share
# one code path. They only add methods: state_dict keys are identical to the exported classes.

SPATIAL_V2_PACKED_OFFSETS: dict[str, tuple[int, int]] = {}
_cursor = 0
for _name, _size in (
    ('spatial', SPATIAL_PATCH_LEN),
    ('global', GLOBAL_DIM),
    ('candidates', CANDIDATE_SLOTS * CANDIDATE_V2_DIM),
    ('candidateMask', CANDIDATE_SLOTS),
    ('graph', GRAPH_NEIGHBORS * GRAPH_NEIGHBOR_DIM),
    ('graphMask', GRAPH_NEIGHBORS),
    ('graphSummary', GRAPH_SUMMARY_DIM),
):
    SPATIAL_V2_PACKED_OFFSETS[_name] = (_cursor, _cursor + _size)
    _cursor += _size
SPATIAL_V2_PACKED_LEN = _cursor  # 8644
del _cursor, _name, _size


def unpack_spatial_v2(obs: torch.Tensor) -> dict[str, torch.Tensor]:
    """Split packed [B, 8644] observations into SpatialPolicyNetV2 inputs (NHWC patch)."""
    if obs.shape[-1] != SPATIAL_V2_PACKED_LEN:
        raise ValueError(f'packed v2 observation must have {SPATIAL_V2_PACKED_LEN} values, got {obs.shape[-1]}')
    batch = obs.shape[0]

    def part(name: str) -> torch.Tensor:
        lo, hi = SPATIAL_V2_PACKED_OFFSETS[name]
        return obs[:, lo:hi]

    return {
        'spatial': part('spatial').reshape(batch, SPATIAL_GRID_SIZE, SPATIAL_GRID_SIZE, SPATIAL_CHANNELS),
        'global': part('global'),
        'candidates': part('candidates').reshape(batch, CANDIDATE_SLOTS, CANDIDATE_V2_DIM),
        'graph': part('graph').reshape(batch, GRAPH_NEIGHBORS, GRAPH_NEIGHBOR_DIM),
        'graphMask': part('graphMask'),
        'graphSummary': part('graphSummary'),
    }


def candidate_action_onehots(obs_row):  # numpy row -> numpy [12, 10]
    """[12, 10] action one-hots of a v1 (304) or packed v2 (8644) observation row."""
    if obs_row.shape[-1] == FEATURE_DIM:
        return obs_row[GLOBAL_DIM:].reshape(CANDIDATE_SLOTS, CANDIDATE_DIM)[:, :ACTION_COUNT]
    if obs_row.shape[-1] == SPATIAL_V2_PACKED_LEN:
        lo, hi = SPATIAL_V2_PACKED_OFFSETS['candidates']
        return obs_row[lo:hi].reshape(CANDIDATE_SLOTS, CANDIDATE_V2_DIM)[:, :ACTION_COUNT]
    raise ValueError(f'unknown observation width {obs_row.shape[-1]}')


def _unroll(step_fn, seq_len: int, h: torch.Tensor, step_mask: torch.Tensor | None) -> tuple[torch.Tensor, torch.Tensor]:
    outputs: list[torch.Tensor] = []
    for t in range(seq_len):
        out_t, next_h = step_fn(t, h)
        if step_mask is not None:
            active = (step_mask[:, t] > 0.5).unsqueeze(-1)
            h = torch.where(active, next_h, h)
        else:
            h = next_h
        outputs.append(out_t)
    return torch.stack(outputs, dim=1), h


def _packed_sequence(model, obs, mask, hidden, step_mask, privileged=None):
    # The patch encoder has no recurrent state. Batch it across time, preserving GRU order.
    batch, length, _ = obs.shape
    flat = unpack_spatial_v2(obs.flatten(0, 1))
    embeddings = model.encode_spatial(flat['spatial']).reshape(batch, length, -1)
    parts = {name: x.unflatten(0, (batch, length)) for name, x in flat.items()}
    h = model.init_hidden(batch, device=obs.device) if hidden is None else hidden

    def advance(t, state):
        inputs = (parts['spatial'][:, t], parts['global'][:, t], parts['candidates'][:, t],
                  mask[:, t], parts['graph'][:, t], parts['graphMask'][:, t], parts['graphSummary'][:, t])
        if privileged is None:
            return SpatialPolicyNetV2.step(model, *inputs, state, embedding=embeddings[:, t])
        return PrivilegedCriticV2.step(model, *inputs, privileged[:, t], state, embedding=embeddings[:, t])

    return _unroll(advance, length, h, step_mask)


class SpatialPolicyV2Packed(SpatialPolicyNetV2):
    """SpatialPolicyNetV2 with the v1 trainer interface over packed observations.

    The trainer's `mask` argument (with padded steps given one dummy legal slot) is the candidate
    mask; the packed candidate mask is only used for logging.
    """

    obs_dim = SPATIAL_V2_PACKED_LEN

    def step(self, obs: torch.Tensor, mask: torch.Tensor, hidden: torch.Tensor | None = None) -> tuple[torch.Tensor, torch.Tensor]:  # type: ignore[override]
        p = unpack_spatial_v2(obs)
        return SpatialPolicyNetV2.step(
            self, p['spatial'], p['global'], p['candidates'], mask, p['graph'], p['graphMask'], p['graphSummary'], hidden,
        )

    def forward_sequence(  # type: ignore[override]
        self,
        obs: torch.Tensor,
        mask: torch.Tensor,
        hidden: torch.Tensor | None = None,
        step_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        return _packed_sequence(self, obs, mask, hidden, step_mask)


class PrivilegedCriticV2Packed(PrivilegedCriticV2):
    """PrivilegedCriticV2 with the v1 critic interface over packed observations (training only)."""

    def step(self, obs: torch.Tensor, mask: torch.Tensor, privileged: torch.Tensor, hidden: torch.Tensor | None = None) -> tuple[torch.Tensor, torch.Tensor]:  # type: ignore[override]
        p = unpack_spatial_v2(obs)
        return PrivilegedCriticV2.step(
            self, p['spatial'], p['global'], p['candidates'], mask, p['graph'], p['graphMask'], p['graphSummary'],
            privileged, hidden,
        )

    def forward_sequence(  # type: ignore[override]
        self,
        obs: torch.Tensor,
        mask: torch.Tensor,
        privileged: torch.Tensor,
        hidden: torch.Tensor | None = None,
        step_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        return _packed_sequence(self, obs, mask, hidden, step_mask, privileged)
