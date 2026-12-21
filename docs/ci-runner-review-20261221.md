# Hosted runner provenance re-review — 2026-12-21

The two hosted-runner exceptions renewed on 2026-11-03 expired on 2026-12-15.
`node scripts/check-ci-provenance.mjs` reports
`provenance exception[0/1] is expired or invalid`, so "Repository validation"
fails on every pull request and the next release would stop at the gate. This
is a renewal after re-checking the actual images, not a bypass, a longer
policy, or a new exception class.

The underlying condition is unchanged: GitHub-hosted runner labels are mutable
and are not exposed as digest-addressable artifacts, so the exception cannot be
closed by anything this repository controls. It is renewed for 42 days, inside
the checker's 45-day maximum, and must be reviewed again before 2027-02-01.

| Existing label | Image observed in CI | Official immutable inventory |
|---|---|---|
| ubuntu-24.04 | 20261129.29.1 | [869a8c5](https://github.com/actions/runner-images/blob/869a8c5bac4db14fb1aa56a3a3aa28db5b23e253/images/ubuntu/Ubuntu2404-Readme.md) (20261129.29.1) |
| windows-2025 | 20261213.340.1 | [e0e698c](https://github.com/actions/runner-images/blob/e0e698c0069024388ecf0f892e63270d337dc4ca/images/windows/Windows2025-VS2026-Readme.md) (20261213.340.1) |

"Image observed in CI" is
[run 50890971261](https://github.com/69755354/newme-platform/actions/runs/50890971261)
(2026-12-21, pull request 634): the runner logs name the image versions and the
`actions/runner-images` tags `ubuntu24/20261129.29` and
`win25-vs2026/20261213.340`, which resolve to the commits in `audit_ref`. The
Ubuntu inventory reports OS 24.04.5 LTS, kernel 7.0.0-1020-azure and
PostgreSQL 16.16 (16.15 at the previous review); the migration replay job,
whose `psql` version gate is exact about what it accepts, passed on this image
in that run, as did CodeQL and the narrow database contract. The Windows
inventory reports OS 10.0.26100 Build 34034 and the Windows checkout job passed
on it. The only failing step in that run was this expired record itself. Both
inventories were read directly from the commits named in `audit_ref`.

Node remains exactly 24.18.0 through the commit-pinned setup action (observed
in the same run). Existing action commits, OCI digests, denied install scripts,
fixed OS labels and the 45-day policy maximum are unchanged. No `*-latest`
label, credential, workflow permission or additional accepted tool version is
introduced. The checker and its expired/overlong/missing-exception refusal
tests are unchanged.

Hosted runner labels remain mutable: an inventory readback does not make the
runner digest-addressable. The compensating controls (fixed OS family, every
external action and OCI image digest-bound, exact Node, release jobs failing
closed on their required tool versions) and their residual risk remain explicit.

The record lapsed for six days because nothing was merged between 2026-12-13
and 2026-12-21; `infra/release/postdeploy-acceptance.md` asks for renewal well
before expiry, so the next review is due in the last week of January 2027.
