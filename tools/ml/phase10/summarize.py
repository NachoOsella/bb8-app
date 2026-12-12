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

FAILURE_CODES = (
    'NONE',
    'MISS_STRUCTURE',
    'MISS_CANDIDATE',
    'PRUNED',
    'NOT_SELECTED',
    'EXEC_FAILED',
    'CROSS_UNRECORDED',
    'WRONG_ZONE',
    'BUDGET_FORCED',
    'NO_ALTERNATIVE',
    'FALSE_HOME',
)

FUNNEL_STEPS = (
    'hadEvidence',
    'hadHypothesis',
    'hadCandidate',
    'survivedTop12',
    'selected',
    'crossed',
    'recordedInMemory',
)


def metrics_for(row: dict[str, Any]) -> tuple[str, ...]:
    extra: list[str] = []
    if 'zonesAndHome' in row['metrics']:
        extra.extend(('allZones', 'zonesAndHome', 'falseHome', 'stalls'))
    if 'usefulZonesAndHome' in row['metrics']:
        extra.append('usefulZonesAndHome')
    return METRICS + tuple(extra)


def _ratio(num: int, den: int) -> dict[str, Any]:
    return {
        'numerator': num,
        'denominator': den,
        'rate': (num / den) if den > 0 else None,
    }


def _pct(num: int, den: int) -> float | None:
    return (100.0 * num / den) if den > 0 else None


def summarize_doorway_funnel(items: list[dict[str, Any]]) -> dict[str, Any]:
    counts: dict[str, int] = {'totalPortals': 0, **{step: 0 for step in FUNNEL_STEPS}}
    # Conditional transition numerators/denominators computed per portal when perPortal is available
    cond_num: dict[str, int] = defaultdict(int)
    cond_den: dict[str, int] = defaultdict(int)
    saw_per_portal = False

    for row in items:
        funnel = row.get('doorwayFunnel')
        if not isinstance(funnel, dict):
            continue
        counts['totalPortals'] += int(funnel.get('totalPortals', 0))
        for step in FUNNEL_STEPS:
            counts[step] += int(funnel.get(step, 0))
        per_portal = funnel.get('perPortal')
        if isinstance(per_portal, list):
            saw_per_portal = True
            for rec in per_portal:
                if not isinstance(rec, dict):
                    continue
                cond_den['evidenceGivenTotal'] += 1
                if rec.get('hadEvidence'):
                    cond_num['evidenceGivenTotal'] += 1
                    cond_den['hypothesisGivenEvidence'] += 1
                    if rec.get('hadHypothesis'):
                        cond_num['hypothesisGivenEvidence'] += 1
                if rec.get('hadHypothesis'):
                    cond_den['candidateGivenHypothesis'] += 1
                    if rec.get('hadCandidate'):
                        cond_num['candidateGivenHypothesis'] += 1
                if rec.get('hadCandidate'):
                    cond_den['top12GivenCandidate'] += 1
                    if rec.get('survivedTop12'):
                        cond_num['top12GivenCandidate'] += 1
                if rec.get('survivedTop12'):
                    cond_den['selectedGivenTop12'] += 1
                    if rec.get('selected'):
                        cond_num['selectedGivenTop12'] += 1
                if rec.get('selected'):
                    cond_den['crossedGivenSelected'] += 1
                    if rec.get('crossed'):
                        cond_num['crossedGivenSelected'] += 1
                if rec.get('crossed'):
                    cond_den['recordedGivenCrossed'] += 1
                    if rec.get('recordedInMemory'):
                        cond_num['recordedGivenCrossed'] += 1

    if saw_per_portal:
        conditional_pct = {
            'evidenceGivenTotal': _pct(cond_num['evidenceGivenTotal'], cond_den['evidenceGivenTotal']),
            'hypothesisGivenEvidence': _pct(cond_num['hypothesisGivenEvidence'], cond_den['hypothesisGivenEvidence']),
            'candidateGivenHypothesis': _pct(cond_num['candidateGivenHypothesis'], cond_den['candidateGivenHypothesis']),
            'top12GivenCandidate': _pct(cond_num['top12GivenCandidate'], cond_den['top12GivenCandidate']),
            'selectedGivenTop12': _pct(cond_num['selectedGivenTop12'], cond_den['selectedGivenTop12']),
            'crossedGivenSelected': _pct(cond_num['crossedGivenSelected'], cond_den['crossedGivenSelected']),
            'recordedGivenCrossed': _pct(cond_num['recordedGivenCrossed'], cond_den['recordedGivenCrossed']),
            'crossedGivenTotal': _pct(counts['crossed'], counts['totalPortals']),
            'recordedGivenTotal': _pct(counts['recordedInMemory'], counts['totalPortals']),
        }
    else:
        conditional_pct = {
            'evidenceGivenTotal': _pct(counts['hadEvidence'], counts['totalPortals']),
            'hypothesisGivenEvidence': _pct(counts['hadHypothesis'], counts['hadEvidence']),
            'candidateGivenHypothesis': _pct(counts['hadCandidate'], counts['hadHypothesis']),
            'top12GivenCandidate': _pct(counts['survivedTop12'], counts['hadCandidate']),
            'selectedGivenTop12': _pct(counts['selected'], counts['survivedTop12']),
            'crossedGivenSelected': _pct(counts['crossed'], counts['selected']),
            'recordedGivenCrossed': _pct(counts['recordedInMemory'], counts['crossed']),
            'crossedGivenTotal': _pct(counts['crossed'], counts['totalPortals']),
            'recordedGivenTotal': _pct(counts['recordedInMemory'], counts['totalPortals']),
        }

    return {'counts': counts, 'conditionalPct': conditional_pct}


def summarize_failure_taxonomy(items: list[dict[str, Any]]) -> dict[str, Any]:
    primary_counts = {code: 0 for code in FAILURE_CODES}
    secondary_counts = {code: 0 for code in FAILURE_CODES if code != 'NONE'}
    classified = 0
    for row in items:
        code = row.get('primaryFailureCode')
        if isinstance(code, str):
            classified += 1
            primary_counts[code] = primary_counts.get(code, 0) + 1
        flags = row.get('secondaryFailureFlags')
        if isinstance(flags, list):
            for flag in flags:
                if isinstance(flag, str):
                    secondary_counts[flag] = secondary_counts.get(flag, 0) + 1
    denom = classified if classified > 0 else len(items)
    primary_rates = {code: (count / denom if denom > 0 else 0.0) for code, count in primary_counts.items()}
    return {
        'episodesClassified': classified,
        'primaryCounts': primary_counts,
        'primaryRates': primary_rates,
        'secondaryCounts': secondary_counts,
    }


def summarize_raw_home_eta(items: list[dict[str, Any]]) -> dict[str, Any]:
    max_vals: list[float] = []
    first_return_vals: list[float] = []
    gt60_missions = 0
    for row in items:
        eta = row.get('rawHomeEtaS')
        if isinstance(eta, dict):
            m = eta.get('maxS')
            fr = eta.get('firstReturnS')
            if isinstance(m, (int, float)) and math.isfinite(m):
                max_vals.append(float(m))
            if isinstance(fr, (int, float)) and math.isfinite(fr):
                first_return_vals.append(float(fr))
            if int(eta.get('gt60Count', 0)) > 0:
                gt60_missions += 1
        else:
            m = row['metrics'].get('rawHomeEtaMaxS')
            if isinstance(m, (int, float)) and math.isfinite(m) and m >= 0:
                max_vals.append(float(m))
                if m > 60.0:
                    gt60_missions += 1
            fr = row['metrics'].get('rawHomeEtaReturnS')
            if isinstance(fr, (int, float)) and math.isfinite(fr) and fr >= 0:
                first_return_vals.append(float(fr))

    max_vals.sort()
    first_return_vals.sort()
    return {
        'missionsWithEta': len(max_vals),
        'medianMaxS': stats.median(max_vals) if max_vals else None,
        'p95MaxS': max_vals[math.ceil(0.95 * len(max_vals)) - 1] if max_vals else None,
        'maxS': max_vals[-1] if max_vals else None,
        'medianFirstReturnS': stats.median(first_return_vals) if first_return_vals else None,
        'missionsGt60': gt60_missions,
    }


def average(items: list[dict[str, Any]]) -> dict[str, Any]:
    def vals(key: str) -> list[float]:
        return [row['metrics'][key] for row in items]

    result: dict[str, Any] = {key: stats.mean(vals(key)) for key in metrics_for(items[0])}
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

    if 'usefulZonesAndHome' in items[0]['metrics']:
        useful_num = sum(int(bool(row['metrics'].get('usefulZonesAndHome', 0))) for row in items)
        result['usefulZonesAndHomeRatio'] = _ratio(useful_num, len(items))

    if 'forcedReserve' in items[0]['metrics']:
        for key in ('forcedReserve', 'forcedNoOptions', 'voluntaryReturn'):
            result[key + 'Count'] = sum(vals(key))
        three = [r['metrics'] for r in items if 8 <= r['stage'] <= 10]
        if not three:
            # Also capture any 3+ zone Phase 12C missions if stages 8-10 aren't present
            three = [r['metrics'] for r in items if r['stage'] >= 8 and r['metrics'].get('entered', 0) >= 1 and (
                r.get('doorwayFunnel', {}).get('totalPortals', 0) >= 2
            )]
        second_reached = sum(m['secondZoneS'] >= 0 for m in three)
        third_reached = sum(m['thirdZoneS'] >= 0 for m in three)
        third_and_home = sum(int(bool(m.get('zonesAndHome', 0))) for m in three)
        third_useful_and_home = sum(int(bool(m.get('usefulZonesAndHome', 0))) for m in three)
        result['threeRoomMissions'] = len(three)
        result['secondRoomReached'] = second_reached
        result['thirdRoomReached'] = third_reached
        result['thirdRoomAndHome'] = third_and_home
        result['thirdRoomUsefulAndHome'] = third_useful_and_home
        result['thirdGivenSecond'] = _ratio(third_reached, second_reached)
        result['thirdAndHomeOverStarted'] = _ratio(third_and_home, len(three))
        result['usefulThirdAndHomeOverStarted'] = _ratio(third_useful_and_home, len(three))

    if any('primaryFailureCode' in row for row in items):
        result['failureTaxonomy'] = summarize_failure_taxonomy(items)
    if any('doorwayFunnel' in row for row in items):
        result['doorwayFunnel'] = summarize_doorway_funnel(items)
        connected_7_10 = [row for row in items if 7 <= row['stage'] <= 10]
        if connected_7_10:
            result['connectedDoorwayFunnel'] = summarize_doorway_funnel(connected_7_10)
    if any('rawHomeEtaS' in row or 'rawHomeEtaMaxS' in row['metrics'] for row in items):
        result['rawHomeEtaS'] = summarize_raw_home_eta(items)

    return result


def paired(group: list[dict[str, Any]], reference: list[dict[str, Any]]) -> dict[str, Any]:
    a = {(r['seed'], r['stage']): r['metrics'] for r in group}
    b = {(r['seed'], r['stage']): r['metrics'] for r in reference}
    if a.keys() != b.keys():
        raise ValueError('Every variant needs the same stage and seed pairs')
    result = {}
    for metric in metrics_for(group[0]):
        clusters = defaultdict(list)
        for seed, stage in sorted(a):
            if metric in ('zoneFraction', 'allZones', 'zonesAndHome', 'usefulZonesAndHome') and stage < 7:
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
    provenance_keys = (
        'rewardVersion', 'previousPolicyHash', 'previousMapHash', 'split',
        'policyHash', 'spatialPolicyHash', 'mapHash', 'impactNoiseDeg', 'maxDurationMs',
        'batteryRuntimeMs', 'falseContactRate',
    )
    settings = {key: documents[0].get(key) for key in provenance_keys}
    if any({key: d.get(key) for key in provenance_keys} != settings for d in documents):
        raise ValueError('Cannot pool different splits, model hashes, or stress settings')
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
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
        **settings,
        'reference': args.reference,
        'overall': {name: average(rows) for name, rows in groups.items()},
        'byStage': {
            name: {
                str(stage): average([r for r in rows if r['stage'] == stage])
                for stage in sorted({r['stage'] for r in rows})
            }
            for name, rows in groups.items()
        },
        'pairedThreeRoom': {
            name: paired([r for r in rows if 8 <= r['stage'] <= 10],
                         [r for r in ref if 8 <= r['stage'] <= 10])
            for name, rows in groups.items()
            if name != args.reference and any(8 <= r['stage'] <= 10 for r in rows)
        },
        'pairedAgainstReference': {
            name: paired(rows, ref) for name, rows in groups.items() if name != args.reference
        },
    }
    args.out.write_text(json.dumps(result, allow_nan=False, indent=2) + '\n')


if __name__ == '__main__':
    main()
