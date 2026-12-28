"""Rolling connection baseline. Only completed five-minute slots influence a switch."""

from math import ceil

from release import require

SLOT_SECONDS = 300
SLOTS = 12 * 3600 // SLOT_SECONDS
MIN_SAMPLES = ceil(SLOTS * 0.90)


def validate(rows):
    require(isinstance(rows, list) and len(rows) <= SLOTS + 1, "invalid traffic history")
    previous = -1
    for row in rows:
        require(
            isinstance(row, list)
            and len(row) == 2
            and all(type(v) is int and v >= 0 for v in row)
            and row[0] > previous,
            "invalid traffic sample",
        )
        previous = row[0]


def record(rows, at, connections):
    validate(rows)
    slot = int(at) // SLOT_SECONDS
    require(not rows or rows[-1][0] <= slot, "clock moved backwards")
    retained = [row for row in rows if slot - SLOTS <= row[0] < slot]
    result = [*retained, [slot, connections]]
    validate(result)
    return result


def ceiling(rows, at, percentile):
    validate(rows)
    slot = int(at) // SLOT_SECONDS
    if not rows or rows[-1][0] > slot:
        return None
    completed = {i: n for i, n in rows if slot - SLOTS <= i < slot}
    if len(completed) < MIN_SAMPLES or slot - 1 not in completed:
        return None
    values = sorted(completed.values())

    def rank(p):
        return values[ceil(len(values) * p / 100) - 1]

    # A flat, busy night has a low percentile too. Require a meaningful
    # drop relative to sustained high traffic, ignoring isolated spikes.
    return min(rank(percentile), rank(90) // 2)
