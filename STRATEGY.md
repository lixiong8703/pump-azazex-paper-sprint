# Strategy notes

## The problem shape

The final is six hours of pump.fun bonding-curve data that does not exist
yet when entries close. Nobody gets to fit the final; the only honest
question is which behaviour has a positive tilt on a fresh window while
clearing two structural bars: at least 20 coins with a round trip of
0.01 SOL or more, drawdown under 50%, and net PnL above zero to be paid.
Fees are the silent opponent: roughly 1.25% curve fee per side plus a
105,000-lamport transaction fee on every order, filled or not, with a 2%
seeded failure rate. A bot that trades often pays the house first and
hopes second. The design therefore splits into a part that tries to make
money rarely and deliberately, and a part that buys guardrail compliance
as cheaply as possible.

## Why the rider only rides big curves

Offline scans of the dev window (648 parameter combinations, recorded in
earlier entries on the same dataset) showed one entry band with a positive
estimate: curves whose real SOL reserve had already reached about 50 SOL.
Smaller bands were negative across the board — early curves are mostly
noise and rugs, and the 1%-of-reserve order cap makes stakes there too
small to matter after fees anyway. At 50 SOL of reserve the cap allows
0.5 SOL, so a 0.15 SOL stake fits comfortably. Three more conditions keep
the entry honest: price at least 1.5x the creation price (the curve has
actually moved), at least 8 distinct buyers and 2 SOL of net inflow inside
the last 30 slots (the move is current and broad, not one wallet painting
the tape), and price within 5% of the 30-slot high (not buying the first
leg down of a dump). Each coin gets exactly one rider entry; a rejected
order may retry up to three attempts, but a filled-and-exited coin is done.

## Exits: bank, cut, or run

Take-profit at +25% and stop-loss at -15% are measured as liquidation
value at the latest reserves against the actual filled cost including
fees, not against the decision-time curve price — the two-slot latency
means the fill price is never the price that triggered the decision, and
pretending otherwise flatters every backtest. The asymmetric band was the
only tested variant whose offline estimate stayed positive after removing
its three best coins; the no-take-profit "lottery" variant earned more on
paper but was entirely three coins deep, which is exactly the profile that
dies on a fresh window. Two exits override the band: a taint event
(creator sells, or any single sell of 3 SOL or more) closes the position
immediately, and 1500 slots is the longest any rider position may sit.
Taint is permanent and also bars probes: informed exit is the clearest
signal the tape offers, and there is no reason to pay fees to re-test it.

## Probes: buying the guardrail on the final's clock

Twenty round trips is a hard bar, and a selective rider alone will not
reach it in six hours — the dev window offered only about fifteen rider
candidates in 24 hours. Probes therefore run on a deadline schedule sized
to the final, not to dev: roughly 54,000 slots at 0.4s per slot. After a
2,000-slot warmup, one probe falls due every 900 slots until 26 have
filled, putting the last deadline at offset 24,500 — the first half of the
final, with six spare coins above the bar. Three details matter. First,
probes count on fills, not on sends, so rejections and seeded failures
trigger a catch-up probe next batch instead of silently shrinking the
total. Second, a probe stakes 0.012 SOL, just over the 0.01 round-trip
minimum, on a coin that traded within the last 1,500 slots and is
untainted; its job is compliance, and its expected cost is budgeted, not
denied. Third, probes never take the last of the five position slots —
that slot stays free for a rider — unless the run passes offset 40,000
still short of the bar, when compliance outranks optionality. Probe exits
(+10% / -20% / 1,800 slots) are wider and slower than the rider's because
the position is tiny and churn only donates transaction fees.

## Bookkeeping that keeps the bot honest

Orders carry deterministic client ids (`rider-<n>`, `probe-<n>`, with `-x`
for exits), so every fill is booked by the kind actually sent. Inferring
kind from a coin's history mislabels a rider entry on a previously probed
coin and manages it with the wrong exit band; tagging at send time removes
that class of bug. Held entries whose position vanished without a sell
fill (harness closes on completion, flattening, writeoff) are swept each
batch so a dead coin cannot block re-entry accounting. All price
comparisons are bigint cross-multiplications over virtual reserves; there
is no clock, randomness, or environment read anywhere, and map iteration
follows insertion order, so two executions emit byte-identical action logs.

## What the dev window says, and what it cannot

On the published dev window the bot nets +0.1426 SOL over 66 fills and 31
coins, clears the guardrail with 31 qualifying round trips, keeps maximum
drawdown at 0.0085 of capital, and stays positive (+0.0906 SOL) at double
fees. The honest caveats are structural. The top three coins contribute
91% of the gains; without them the window is negative. The 50 SOL reserve
threshold is a single-threshold spike in the offline scan — neighbouring
bands were negative — so part of the dev result may be threshold luck
rather than edge. Coins created before the final window opens have no
creation price in the tape and can never pass the rider's 1.5x test, which
shrinks the candidate pool further. And if the final six hours produce no
qualifying curve at all, the score is whatever the probes lose, likely
slightly negative and unpaid. That is the accepted shape of the bet: small
bounded cost for compliance, concentrated upside if a real curve runs.
