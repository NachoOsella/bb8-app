"""Offline invariants for guided PPO, curriculum resume and map labels. No optimizer steps or exports."""
from pathlib import Path
import argparse

import numpy as np
import torch

from curriculum import CurriculumManager, EpisodeSpec
from map_v2_data import MapV1ShardDataset, build_multitask_batch
from train_policy import (BridgePool, Phase10AsymmetricCritic, Phase10PolicyGRU, build_ppo_chunks,
                          collect_episodes, summarize_episodes)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir', type=Path)
    args = parser.parse_args()
    torch.set_num_threads(1)
    torch.manual_seed(7)
    curriculum = CurriculumManager(seed=7)
    batch = curriculum.sample_train_batch(24)
    assert {1, 7, 8, 9, 10} <= {s.stage for s in batch}
    assert sum(s.source == 'preview' for s in batch) == 4
    assert all(s.split == 'train' for s in batch)
    resumed = CurriculumManager(seed=0)
    resumed.load_state_dict(curriculum.state_dict())
    assert resumed.sample_train_batch(17) == curriculum.sample_train_batch(17)
    actor, critic = Phase10PolicyGRU(), Phase10AsymmetricCritic()
    with BridgePool(2) as pool:
        episodes = collect_episodes(pool, [EpisodeSpec(1, 8, 'train', 'guided'), EpisodeSpec(2, 7, 'train', 'current')],
                                    actor, mode='sample', gen=torch.Generator().manual_seed(7))
    guided = episodes[0]
    assert 0 < guided.guided_steps <= 8
    assert np.array_equal(guided.actions[:guided.guided_steps], guided.teacher[:guided.guided_steps])
    for ep in episodes:
        chunks, _ = build_ppo_chunks([ep], actor, critic, tau_sec=150, gae_lambda=.95, seq_len=3)
        assert sum(c.step_mask.sum() for c in chunks) == ep.length - ep.guided_steps
        if chunks:
            assert np.array_equal(chunks[0].features[0], ep.features[ep.guided_steps])
        assert np.isclose(ep.total_return, ep.metrics['score'], atol=1e-5)
        assert all(np.isfinite(c.advantages).all() for c in chunks)
    summary = summarize_episodes(episodes)
    assert summary['choiceSteps'] == sum(summary['actionTypeHistogram'].values())
    print('Verified curriculum replay, guided steps, real choices and telescoping rewards.', summary['choiceSteps'])
    if args.data_dir:
        dataset = MapV1ShardDataset(args.data_dir / 'train', 160)
        assert dataset.exact_passages
        batch = build_multitask_batch(dataset, np.arange(len(dataset)))
        assert (batch['opening'] * batch['mask']).sum() > 0
        assert not (batch['opening'] * batch['wall']).any()
        assert (batch['opening'].sum(dim=(1, 2, 3)) == 0).any()
        print('Verified supervised free passage cells and explicit negative crops.')


if __name__ == '__main__':
    main()
