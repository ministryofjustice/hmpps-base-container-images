# HMPPS Base Container Images

Lean, security-focused base images for Java (Temurin and distroless), Node.js (Alpine and distroless), and Python applications used across HMPPS.

## Repositories

| Image family | Repository | Example pull |
|--------------|------------|--------------|
| Java (Temurin JRE) | `ghcr.io/ministryofjustice/hmpps-eclipse-temurin` | `docker pull ghcr.io/ministryofjustice/hmpps-eclipse-temurin:21-jre-jammy` |
| Java (Distroless) | `ghcr.io/ministryofjustice/hmpps-distroless-java` | `docker pull ghcr.io/ministryofjustice/hmpps-distroless-java:25-jre` |
| Node.js (Alpine) | `ghcr.io/ministryofjustice/hmpps-node` | `docker pull ghcr.io/ministryofjustice/hmpps-node:24-alpine` or `docker pull ghcr.io/ministryofjustice/hmpps-node:26-alpine` |
| Node.js (Distroless) | `ghcr.io/ministryofjustice/hmpps-distroless-node` | `docker pull ghcr.io/ministryofjustice/hmpps-distroless-node:24` or `docker pull ghcr.io/ministryofjustice/hmpps-distroless-node:26` |
| Python | `ghcr.io/ministryofjustice/hmpps-python` | `docker pull ghcr.io/ministryofjustice/hmpps-python:python3.13-alpine` |

## Variants

Java:
- `21-jre-jammy`
- `25-jre-jammy`
- `21-jre` (distroless)
- `25-jre` (distroless)

Node:
- `24-alpine`
- `24-alpine-runtime` — same as `24-alpine` but with package managers (npm, yarn, corepack) removed
- `24` (distroless)
- `26-alpine`
- `26-alpine-runtime` — same as `26-alpine` but with package managers (npm, yarn, corepack) removed
- `26` (distroless)

Python:
- `python3.13-alpine`

All images are built multi-arch: `linux/amd64` and `linux/arm64`.

## Tagging Scheme

Each variant always has its raw variant tag (e.g. `21-jre-jammy`). Additional dynamic tags are **prefixed by the variant** to avoid collisions:

| Tag Type | Example | When Present |
|----------|---------|--------------|
| Schedule date | `21-jre-jammy-20251120` | Only on weekday 05:00 UTC scheduled build |
| Branch | `21-jre-jammy-initial-commit` | On branch builds (non-schedule) |
| PR | `21-jre-jammy-pr-123` | On pull request builds (if enabled) |
| Git SHA | `21-jre-jammy-<shortsha>` | All legacy builds |
| Raw variant | `21-jre-jammy` | All builds |

The `:latest` tag is selectively enabled per matrix entry in CI. Consumers should prefer explicit variant tags.

### Versioned releases

All variants share one repository release version. For example, a release
`v1.1.1` adds these tags to `ghcr.io/ministryofjustice/hmpps-node`:

| Tag | Meaning |
|-----|---------|
| `24-alpine-v1.1.1` | Full release version; this workflow never replaces a different digest |
| `24-alpine-v1.1` | Latest complete patch release within 1.1 |
| `24-alpine-v1` | Latest complete release within major version 1 |

Each matrix entry gets the same suffixes on its own variant prefix and image
repository, including future variants from their introducing release onward.
Old versions are not backfilled for a newly introduced variant. Full-version
tags keep their recorded digest; `v1.1` advances for patch releases but not
`v1.2.0`, while `v1` advances for both patch and minor releases. Recovery of an
older version does not move these aliases backward.

Existing `24-alpine`, `24-alpine-main`, `24-alpine-<shortsha>`, date tags and
selective `latest` mappings continue to refresh through their existing build
events. Release-mode builds do not update any of those legacy tags. Scheduled
rebuilds do not create semantic releases or refresh version aliases.

GHCR tags are mutable. Full-version protection here is enforced by workflow
checks and serialized promotion, **not registry-enforced immutability**.
Restrict other package writers: GHCR does not offer this workflow an atomic
create-only tag operation, so an unrelated writer can race a check or alter a
tag afterward. Pin production deployments to the recorded multi-architecture
manifest digest for reproducibility:

```sh
docker pull ghcr.io/ministryofjustice/hmpps-node@sha256:<manifest-digest>
```

Major/minor and legacy tags are moving targets. Pull them explicitly when
refreshing a local cache; a cached image is not automatically replaced merely
because its registry tag moved.

### Release automation and recovery

`release.config.mjs` analyzes Conventional Commits on main only: `fix:` bumps
the patch, `feat:` bumps the minor, and `!` or `BREAKING CHANGE:` bumps the
major. Non-release commits such as `docs:` do not create a release. The first
eligible release is `1.0.0`; there are no prereleases or npm publications.
Release notes are published on GitHub, without committing generated versions
or changelogs back to main.

The release workflow waits for a successful main-push image build. It uses
`GITHUB_TOKEN` with explicit contents/actions permissions, not an additional
App or PAT secret. Token-created tag pushes do not trigger another workflow,
so the release integration explicitly dispatches the image workflow at the
created Git tag and waits for that exact run.

Before enabling automatic publication:

1. Confirm the repository has Actions access to all five existing GHCR packages
   and review other package writers. Do not weaken repository protection.
2. Run `Release Container Images` manually on main with `dry_run=true`.
   Review the computed version, repository push dry-run authentication and
   authenticated read/manifest checks for every current GHCR variant.
   Non-mutating checks cannot prove every actual registry write permission.
3. Run `Build Base Container Images` manually on main with
   `release_dry_run=true` and no `release_version`. This explicitly builds and
   scans locally without publishing, unlike an ordinary manual run on main.
4. After reviewing these results, set the repository variable
   `ENABLE_IMAGE_RELEASES=true`. Main-push releases then run automatically;
   a main-only manual non-dry run is also available.
5. Verify every full-version and major/minor tag remotely on the first release,
   including its amd64/arm64 descriptors and unchanged legacy aliases.

Release builds publish isolated `*-candidate-*` staging references and scan
their digests. After every variant succeeds, promotion freezes
`release-ledger.json` on the draft GitHub release, containing the source SHA,
matrix and verified index digests. Promotion checks all full-tag conflicts
before writing, rechecks before each write, and verifies exact digest
preservation. Existing same-digest tags are accepted on retry. Different-digest
tags and registry authentication/transport errors fail rather than being
treated as missing tags.

Only after every full-version tag is verified are the major/minor aliases
updated and the draft finalized. Publication across repositories/tags is not
atomic: a failure can leave some tags published or some aliases updated. The
release remains draft, and further releases are blocked until recovery.
Never delete successful full-version tags as a rollback.

To recover, run `Release Container Images` on main with `dry_run=false` and
`resume_version=1.0.0` (or the failed version). It dispatches the original Git
tag, reuses frozen digests, repairs missing tags/aliases, and finalizes that
release. If the Git tag exists but draft creation failed, recovery recreates a
draft using GitHub-generated notes before dispatch. Do not simply rerun
semantic-release: the existing tag may make it report no new release.

Do not remove staging references needed by incomplete releases or replace the
frozen ledger. Before freezing, failed candidate builds can be retried; after
freezing, a missing recorded digest is a recovery error, not permission to
rebuild different content under the same version. No automatic package
deletion is performed. Completed release digests are retained by their version
tags. GitHub concurrency does not guarantee FIFO processing: pending events
can be replaced and eligible commits can be batched into one release.

## CI/CD Overview

- Weekday scheduled build: 05:00 UTC (creates date tags)
- Push to `main`, PR, and manual dispatch builds are enabled
- Multi-platform build/push via Buildx
- Slack notification on workflow failure

## Upgrading Base Versions (Workflow-Only)

The [caller workflow](.github/workflows/build-images.yml) owns the events,
concurrency and image matrix. Each row calls the
[reusable Docker workflow](.github/workflows/build-docker-image.yml), which
builds, tags, scans and sends notifications for that image.

The `flavour` field describes build or runtime use; it does not change tags or
image contents. Repository names and tags still come from `image_name` and
`tag_prefix`. All current variants use Docker; future backends can be added
separately without changing the existing tag contract.

To upgrade image versions, update the matrix in `.github/workflows/build-images.yml` instead of editing Dockerfiles.

The workflow matrix controls:
- `image_name`: output repository suffix (for example `eclipse-temurin`, `distroless-node`, `python`)
- `context`: Docker build context directory
- `dockerfile`: Dockerfile path
- `tag_prefix`: raw variant tag and prefix for dynamic tags
- `publish_latest`: whether to publish `latest` for that matrix entry
- `flavour`: descriptive `build` or `runtime` classification

Example matrix entry:

```yaml
- image_name: eclipse-temurin
  flavour: runtime
  context: images/java/eclipse-temurin
  dockerfile: images/java/eclipse-temurin/Dockerfile.java25
  tag_prefix: 25-jre-jammy
  publish_latest: true
```

How updates work:
- Existing tag refresh: keep the same `tag_prefix`; scheduled rebuilds (`cron`) run with `pull: true`, so the latest upstream base layers are pulled automatically.
- New tag adoption: update `dockerfile` (and/or its `FROM` image tag), then keep or change `tag_prefix` to the published tag you want.
- New variant publish: add a new matrix row with `image_name`, `context`, `dockerfile`, `tag_prefix`, and `publish_latest`.

When moving to a new tag, verify:
- The upstream tag in the Dockerfile `FROM` exists and is supported for your target architecture (`linux/amd64`, `linux/arm64`).
- The selected `context`/`dockerfile` paths match repository layout.
- Consumers pin to the explicit variant tag (for example `25-jre-jammy`) rather than relying on `latest`.

Run the workflow and release tests from the repository root. Python 3.10+,
Node 24.10+ and a running Docker daemon are required. The Node integration test
starts a disposable registry on a loopback-only ephemeral port and removes it
when finished; it does not write to GHCR.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-test.txt
npm ci --ignore-scripts
python -m pytest -q --hosts=local:// tests/test_build_workflow.py
npm test
```

PRs and non-main manual runs remain local AMD64 builds; main and weekday
scheduled runs publish AMD64/ARM64 images. Reusable workflow extraction changes
displayed job/check names: before merging, compare the new CI check names with
any required branch-protection checks and coordinate updates with maintainers.
Exercise the split with a PR or a manual run on a feature branch, not main
(manual runs on main still publish). After the run, list its check names with
`gh run view <run-id> --json jobs --jq '.jobs[].name'` and confirm all 11 variants
build and scan without publishing before updating any required checks.

## Security Upgrades

All Dockerfiles use a multi-stage build pattern to ensure OS security patches are always applied fresh:

```dockerfile
FROM base-image AS base
# ... setup steps ...

FROM base AS security-upgrades
RUN apk upgrade --no-cache  # or apt-get upgrade for Ubuntu
```

The CI workflow uses BuildKit's `--no-cache-filter=security-upgrades` to skip the cache for this stage, ensuring `apk upgrade` / `apt-get upgrade` always fetches the latest patches — even when other layers are cached.

Distroless images use prep/runtime stages and do not include a `security-upgrades` stage.
