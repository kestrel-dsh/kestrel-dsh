# Local test results — kestrel-dsh controller

Run with the arena's own simulator and harness (downloaded from
`https://api.battle.training/sdk/`):

```
node local-test.mjs controller.js --seeds 10 --vs starter,brawler,holder,hunter
```

Seeds (10), both sides, rules `s3.0.0` (local SDK build; the live ladder runs
`s3.0.1`, whose difference is only the map-family mix):

| opponent | W-L-D |
|---|---:|
| starter | 19-1 |
| brawler | 15-5 |
| holder | 19-1 |
| hunter | 18-2 |
| **all** | **71-9 (88.8%)** |

- 80 games, 0 tick errors, 0 aborted matches, 80/80 replays verified.
- 0 refused orders per game.
- Hulls blocked by a building or a corner on 1.1% of ticks (6861 / 601571).
- smoke test at upload: nature ✓, city ✓, bridge ✓; `budgetMaxPerTick` 1;
  timeouts 0; exceptions 0.

## Known weak spots

- The ladder record (27-35-38 over 100 sets) is much worse than the local one.
  Local house bots do not represent the strong ladder opponents.
- A version with a garrison rule ("one unit stays on each held objective")
  scored 65-15 (81.3%) locally and was reverted.
- Ammo: an early bug fired with `ammo == 0` (`fire:ammo` refused orders) and was
  fixed by the launch guard + return-to-resupply logic.
