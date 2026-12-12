"""Merge disjoint Phase 10 mission reports and summarize paired results by seed cluster."""

from __future__ import annotations

import argparse
import json
import math
import random
import statistics as stats
from collections import defaultdict
from pathlib import Path
from typing import Any

METRICS = (
    'coverage30', 'coverage60', 'coverage90', 'coverage120', 'coverage180', 'coverage',
    'precision', 'contacts', 'turns', 'ate', 'returned', 'actualHome', 'home', 'elapsed',
    'zoneFraction', 'wallCellsPerContact', 'coveragePerMinute',
)


def metrics_for(row: dict) -> tuple[str, ...]:
    extra = ('allZones', 'zonesAndHome', 'falseHome', 'stalls') if 'zonesAndHome' in row['metrics'] else ()
    return METRICS + extra


def average(items: list[dict[str, Any]]) -> dict[str, Any]:
    def vals(key: str) -> list[float]:
        return [row['metrics'][key] for row in items]

    result = {key: stats.mean(vals(key)) for key in metrics_for(items[0])}
    returns = [t for t in vals('returnSeconds') if t >= 0]
    home = sorted(vals('home'))
    connect = [row['metrics']['zoneFraction'] for row in items if row['stage'] >= 7]
    simple = [row['metrics']['first80'] for row in items if row['stage'] <= 3]
    result.update({
        'episodes': len(items),
        'successRate': stats.mean(row['success'] for row in items),
        'medianHomeM': stats.median(home),
        'p95HomeM': home[math.ceil(0.95 * len(home)) - 1],
        'medianReturnSeconds': stats.median(returns) if returns else None,
        'allConnectedZones': sum(x == 1 for x in connect),
        'connectedMissions': len(connect),
        'simpleReached80Within90': sum(0 <= t <= 90 for t in simple),
        'simpleMissions': len(simple),
        'stalls': sum(vals('stalls')),
        'recoveries': sum(vals('recoveries')),
        'worst': {k: min(items, key=lambda row: row['metrics']['score'])[k] for k in ('stage', 'seed')},
    })
    if 'forcedReserve' in items[0]['metrics']:
        for key in ('forcedReserve', 'forcedNoOptions', 'voluntaryReturn'):
            result[key + 'Count'] = sum(vals(key))
        three = [r['metrics'] for r in items if r['stage'] >= 8]
        result['threeRoomMissions'] = len(three)
        result['thirdRoomReached'] = sum(m['thirdZoneS'] >= 0 for m in three)
        result['thirdRoomAndHome'] = sum(m['zonesAndHome'] for m in three)
    return result


def paired(group: list[dict], reference: list[dict]) -> dict[str, Any]:
    a = {(r['seed'], r['stage']): r['metrics'] for r in group}
    b = {(r['seed'], r['stage']): r['metrics'] for r in reference}
    if a.keys() != b.keys():
        raise ValueError('Every variant needs the same stage and seed pairs')
    result = {}
    for metric in metrics_for(group[0]):
        clusters = defaultdict(list)
        for seed, stage in sorted(a):
            if metric in ('zoneFraction', 'allZones', 'zonesAndHome') and stage < 7:
                continue
            clusters[seed].append(a[seed, stage][metric] - b[seed, stage][metric])
        if not clusters:
            continue
        values = [stats.mean(cluster) for cluster in clusters.values()]
        rng = random.Random(917_380)
        if len(values) > 1:
            intervals = sorted(stats.mean(rng.choices(values, k=len(values))) for _ in range(2000))
            bounds = [intervals[50], intervals[1949]]
        else:
            bounds = None
        result[metric] = {'mean': stats.mean(values), 'interval95': bounds}
    return result


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('reports', type=Path, nargs='+')
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--reference', default='heuristic')
    args = p.parse_args()
    documents = [json.loads(path.read_text()) for path in args.reports]
    provenance_keys = ('rewardVersion', 'previousPolicyHash', 'previousMapHash', 'split', 'policyHash', 'mapHash', 'impactNoiseDeg', 'maxDurationMs', 'batteryRuntimeMs', 'falseContactRate')
    settings = {key: documents[0].get(key) for key in provenance_keys}
    if any({key: d.get(key) for key in provenance_keys} != settings for d in documents):
        raise ValueError('Cannot pool different splits, model hashes, or stress settings')
    groups = defaultdict(list)
    seen = set()
    for doc in documents:
        for row in doc['rows']:
            key = (row['variant'], row['stage'], row['seed'])
            if key in seen:
                raise ValueError(f'Duplicate mission: {key}')
            seen.add(key)
            groups[row['variant']].append(row)
    ref = groups.get(args.reference)
    if not ref:
        raise ValueError(f'Missing reference: {args.reference}')
    result = {
        **settings, 'reference': args.reference,
        'overall': {name: average(rows) for name, rows in groups.items()},
        'byStage': {name: {str(stage): average([r for r in rows if r['stage'] == stage])
                           for stage in sorted({r['stage'] for r in rows})} for name, rows in groups.items()},
        'pairedThreeRoom': {name: paired([r for r in rows if r['stage'] >= 8],
                                          [r for r in ref if r['stage'] >= 8])
                            for name, rows in groups.items() if name != args.reference and any(r['stage'] >= 8 for r in rows)},
        'pairedAgainstReference': {name: paired(rows, ref) for name, rows in groups.items() if name != args.reference},
    }
    args.out.write_text(json.dumps(result, allow_nan=False, indent=2) + '\n')


if __name__ == '__main__':
    main()
