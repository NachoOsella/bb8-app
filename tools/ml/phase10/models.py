"""PyTorch definitions for Phase 10 models (mirror of app/src/brain/ml/phase10*.ts).

Tensor names, shapes, gate order, and operation order are a strict contract with the pure-TypeScript
inference in app/src/brain/ml/phase10Policy.ts and app/src/brain/ml/phase10MapCompleter.ts.
Only change tensor layouts alongside the TypeScript code and a new architecture id.
"""
from __future__ import annotations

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
