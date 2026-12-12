"""Offline trainer device selection. Keep exports and simulator sampling on CPU."""
import sys

import torch


def training_device(requested: str) -> torch.device:
    if requested == 'cuda':
        if torch.cuda.is_available():
            torch.backends.cudnn.benchmark = False
            torch.backends.cudnn.deterministic = True
            return torch.device('cuda')
        print('CUDA unavailable, falling back to CPU', file=sys.stderr)
    return torch.device('cpu')
