# Hosted CI comparison, 2026-12-10

Five GitHub-hosted `ubuntu-latest` jobs per side used ubuntu-26.04. Job times below exclude queue time and include container setup and cleanup. All jobs and their lint, typecheck, migration, unit, integration, build, browser install and smoke steps succeeded. Both matrices used the same source and workload; their workflow diff changes the branch trigger and Chromium install command only. The later security test in this PR is not included in these benchmark jobs.

| Measurement | Before | After |
| --- | --- | --- |
| Job time, seconds | 242, 271, 285, 290, 301 | 233, 236, 267, 275, 279 |
| Median job time | 285 s | 267 s |
| Playwright install step, seconds | 16, 20, 21, 23, 28 | 5, 5, 5, 5, 6 |
| Median install step | 21 s | 5 s |
| Total runner time for five jobs | 23.15 min | 21.50 min |

The observed median job reduction is 18 s (6.3%), but the job ranges overlap and the runs were sequential, not interleaved. The end-to-end improvement is inconclusive. Browser installation consistently fell by 11–23 s across the observed ranges. The five-job totals are measured sums, not normal per-commit usage. GitHub billing rounds job durations separately.

Baseline run: https://github.com/0x4Nayan04/Hikyaku/actions/runs/48510457279, revision `441bf36c54c72434ff2efc62ca1479bf7f189487`. After run: https://github.com/0x4Nayan04/Hikyaku/actions/runs/48511755364, revision `51f0c543f7e0fadbc86831e29ae1467c4bfd6439`. Both derive from `cd5aa3b`. A preliminary single-job trial is recorded separately and is not included in the comparison. Full job and step timestamps are in the adjacent JSON files. The pnpm cache was enabled on both sides; the cache hit state and image version were not established. These runs do not measure Docker builds.

The new command relies on libraries already present on the GitHub runner image. A future image change may require restoring dependency installation. The smoke tests passed on all five after jobs. The baseline's median 21 s browser install bounds the gain from this change alone; it cannot yield a 10x reduction in the full 285 s job. No general CI speed ceiling was measured.
