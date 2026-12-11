"""PyTorch definitions of the Phase 9 models (doc 18, ADR-028).

These classes are the training-side mirror of the pure-TypeScript forward pass in
app/src/brain/ml/. Tensor names, shapes and operation order are a contract: change
them only together with the TypeScript architecture and a new architecture id.
"""
from __future__ import annotations

import torch
from torch import nn
import torch.nn.functional as F


class SepConv(nn.Module):
    """Depthwise 3x3 (pad 1, stride s, bias) -> pointwise 1x1 (bias) -> ReLU."""

    def __init__(self, cin: int, cout: int, stride: int = 1):
        super().__init__()
        self.dw = nn.Conv2d(cin, cin, 3, stride=stride, padding=1, groups=cin, bias=True)
        self.pw = nn.Conv2d(cin, cout, 1, bias=True)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return F.relu(self.pw(self.dw(x)))


class MapCompleterUNetV1(nn.Module):
    """architecture 'map-completer-unet-v1': NHWC [64,64,3] -> [64,64,1] probability.

    forward() takes NCHW float32 [B,3,64,64] and returns LOGITS [B,1,64,64]; the
    exported/TypeScript model applies the sigmoid. Concatenation order in the decoder is
    [upsampled, skip]. Upsampling is nearest-neighbour x2.
    """

    architecture = 'map-completer-unet-v1'

    def __init__(self):
        super().__init__()
        self.enc0 = nn.ModuleList([SepConv(3, 16), SepConv(16, 16)])
        self.enc1_down, self.enc1 = SepConv(16, 32, 2), nn.ModuleList([SepConv(32, 32)])
        self.enc2_down, self.enc2 = SepConv(32, 48, 2), nn.ModuleList([SepConv(48, 48)])
        self.bott_down, self.bott = SepConv(48, 64, 2), nn.ModuleList([SepConv(64, 64)])
        self.dec2 = nn.ModuleList([SepConv(64 + 48, 48), SepConv(48, 48)])
        self.dec1 = nn.ModuleList([SepConv(48 + 32, 32), SepConv(32, 32)])
        self.dec0 = nn.ModuleList([SepConv(32 + 16, 16), SepConv(16, 16)])
        self.head = nn.Conv2d(16, 1, 1, bias=True)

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
        d2 = self._run(self.dec2, torch.cat([up(b), e2], 1))
        d1 = self._run(self.dec1, torch.cat([up(d2), e1], 1))
        d0 = self._run(self.dec0, torch.cat([up(d1), e0], 1))
        return self.head(d0)

    def export_tensors(self) -> list[tuple[str, torch.Tensor]]:
        """(name, tensor in TypeScript layout) in weights.bin order."""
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
        out.append(('head.weight', self.head.weight.permute(2, 3, 1, 0)))
        out.append(('head.bias', self.head.bias))
        return out


POLICY_INPUT = 15 * 15 * 3 + 10  # 685
POLICY_ACTIONS = 7


def split_policy_input(x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """[B,685] flat (NHWC image first, then 10 scalars) -> NCHW image [B,3,15,15], scalars [B,10]."""
    image = x[:, :675].reshape(-1, 15, 15, 3).permute(0, 3, 1, 2)
    return image, x[:, 675:]


class ExplorePolicyV1(nn.Module):
    """architecture 'explore-policy-v1': [685] -> 7 action logits.

    conv3x3 3->8 (pad 1) -> ReLU -> maxpool 2x2 stride 2 (15->7, floor) -> flatten NHWC
    (index (y*7+x)*8+c) -> concat 10 scalars -> dense 402->64 -> ReLU -> dense 64->7.
    """

    architecture = 'explore-policy-v1'

    def __init__(self):
        super().__init__()
        self.conv = nn.Conv2d(3, 8, 3, padding=1, bias=True)
        self.fc1 = nn.Linear(7 * 7 * 8 + 10, 64)
        self.fc2 = nn.Linear(64, POLICY_ACTIONS)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        image, scalars = split_policy_input(x)
        h = F.max_pool2d(F.relu(self.conv(image)), 2)
        h = h.permute(0, 2, 3, 1).reshape(x.shape[0], -1)
        return self.fc2(F.relu(self.fc1(torch.cat([h, scalars], 1))))

    def export_tensors(self) -> list[tuple[str, torch.Tensor]]:
        return [
            ('conv.weight', self.conv.weight.permute(2, 3, 1, 0)),  # [8,3,3,3] -> [3,3,3,8]
            ('conv.bias', self.conv.bias),
            ('fc1.weight', self.fc1.weight.t()),  # [64,402] -> [402,64]
            ('fc1.bias', self.fc1.bias),
            ('fc2.weight', self.fc2.weight.t()),
            ('fc2.bias', self.fc2.bias),
        ]
