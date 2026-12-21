import json
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
VARIANTS = [
    ("eclipse-temurin", "images/java/eclipse-temurin", "Dockerfile.java21", "21-jre-jammy", False),
    ("eclipse-temurin", "images/java/eclipse-temurin", "Dockerfile.java25", "25-jre-jammy", True),
    ("distroless-java", "images/java/distroless", "Dockerfile.java21", "21-jre", False),
    ("distroless-java", "images/java/distroless", "Dockerfile.java25", "25-jre", True),
    ("node", "images/node/alpine", "Dockerfile", "24-alpine", False),
    ("node", "images/node/alpine", "Dockerfile.node26", "26-alpine", False),
    ("node", "images/node/alpine-runtime", "Dockerfile", "24-alpine-runtime", True),
    ("node", "images/node/alpine-runtime", "Dockerfile.node26", "26-alpine-runtime", False),
    ("distroless-node", "images/node/distroless", "Dockerfile", "24", True),
    ("distroless-node", "images/node/distroless", "Dockerfile.node26", "26", False),
    ("python", "images/python/alpine", "Dockerfile", "python3.13-alpine", True),
]


@pytest.fixture
def documents(host):
    return {
        name: yaml.safe_load(host.file(str(ROOT / f".github/workflows/{name}.yml")).content_string)
        for name in ("build-images", "build-docker-image", "release")
    }


def events(document):
    # YAML 1.1 interprets GitHub Actions' unquoted "on" key as True.
    return document["on"] if "on" in document else document[True]


def test_existing_variants_and_latest_owners(host, documents):
    job = documents["build-images"]["jobs"]["build-scan-push"]
    rows = job["strategy"]["matrix"]["include"]
    assert [
        (row["image_name"], row["context"], Path(row["dockerfile"]).name,
         row["tag_prefix"], row["publish_latest"])
        for row in rows
    ] == VARIANTS
    assert len({(row["image_name"], row["tag_prefix"]) for row in rows}) == 11
    for row in rows:
        assert isinstance(row["tag_prefix"], str)
        assert isinstance(row["publish_latest"], bool)
        assert host.file(str(ROOT / row["dockerfile"])).is_file
    assert job["strategy"]["fail-fast"] is False


def test_event_and_reusable_boundary(documents):
    caller = documents["build-images"]
    interface = events(documents["build-docker-image"])["workflow_call"]
    job = caller["jobs"]["build-scan-push"]
    triggers = events(caller)
    assert sorted(triggers) == ["pull_request", "push", "schedule", "workflow_dispatch"]
    assert triggers["push"] == {"branches": ["main"]}
    assert triggers["schedule"] == [{"cron": "0 5 * * 1-5"}]
    assert caller["concurrency"]["group"] == "${{ github.workflow }}-${{ github.ref }}"
    assert caller["concurrency"]["cancel-in-progress"] == "${{ !inputs.release_version }}"
    assert job["uses"] == "./.github/workflows/build-docker-image.yml"
    assert set(job["needs"]) == {"validate", "release-context"}
    assert job["if"] == (
        "${{ always() && needs.validate.result == 'success' && "
        "(needs.release-context.result == 'success' || "
        "(needs.release-context.result == 'skipped' && inputs.release_version == '')) }}"
    )
    assert "runs-on" not in job
    assert "timeout-minutes" not in job
    assert "env" not in job
    for name in ("image_name", "context", "dockerfile", "tag_prefix", "registry"):
        assert interface["inputs"][name] == {"required": True, "type": "string"}
    assert interface["inputs"]["publish_latest"] == {"required": True, "type": "boolean"}
    for name in ("release_version", "source_ref", "release_digest"):
        assert interface["inputs"][name] == {"type": "string", "default": ""}
    assert interface["inputs"]["dry_run"] == {"type": "boolean", "default": False}
    for name in ("image_name", "context", "dockerfile", "tag_prefix", "publish_latest"):
        assert job["with"][name] == "${{ matrix." + name + " }}"
    assert job["with"]["registry"] == "ghcr.io"
    assert sorted(job["secrets"]) == ["HMPPS_SNYK_API_KEY", "HMPPS_SRE_SLACK_BOT_TOKEN"]
    for name, value in job["secrets"].items():
        assert value == "${{ secrets." + name + " }}"
        assert interface["secrets"][name] == {"required": False}
    assert "GITHUB_TOKEN" not in interface["secrets"]
    assert job["permissions"] == {"contents": "read", "packages": "write", "security-events": "write"}
    assert job["permissions"] == documents["build-docker-image"]["jobs"]["build"]["permissions"]
    assert "concurrency" not in documents["build-docker-image"]


def test_legacy_metadata_scan_and_failure_contract(documents):
    job = documents["build-docker-image"]["jobs"]["build"]
    assert job["runs-on"] == "ubuntu-latest"
    assert job["timeout-minutes"] == 20
    steps = job["steps"]
    metadata_step = next(step for step in steps if step.get("id") == "meta")
    assert metadata_step["if"] == "inputs.release_version == ''"
    metadata = metadata_step["with"]
    assert metadata["images"] == "${{ inputs.registry }}/${{ github.repository_owner }}/hmpps-${{ inputs.image_name }}"
    assert metadata["flavor"] == "latest=false\n"
    assert [line.strip() for line in metadata["tags"].splitlines()
            if not line.strip().startswith("#")] == [
        "type=schedule,pattern={{date 'YYYYMMDD'}},prefix=${{ inputs.tag_prefix }}-",
        "type=ref,event=branch,prefix=${{ inputs.tag_prefix }}-",
        "type=ref,event=tag,prefix=${{ inputs.tag_prefix }}-",
        "type=ref,event=pr,prefix=${{ inputs.tag_prefix }}-",
        "type=sha,prefix=${{ inputs.tag_prefix }}-",
        "type=raw,value=${{ inputs.tag_prefix }}",
        "type=raw,value=latest,enable=${{ inputs.publish_latest }}",
    ]
    candidate = next(step for step in steps if step.get("id") == "release_meta")
    assert candidate["if"] == "inputs.release_version != ''"
    assert candidate["with"]["flavor"] == "latest=false"
    assert candidate["with"]["tags"].startswith("type=raw,value=${{ inputs.tag_prefix }}-candidate-")
    build = next(step for step in steps if step.get("id") == "build_image")
    assert build["if"] == "inputs.release_digest == ''"
    assert build["with"]["pull"] is True
    assert build["with"]["cache-from"] == "type=gha"
    assert build["with"]["cache-to"] == "type=gha,mode=max"
    assert build["with"]["no-cache-filters"] == "security-upgrades"
    scan = next(step for step in steps if step.get("id") == "snyk-scan")
    assert scan["uses"] == "ministryofjustice/hmpps-github-shared-actions/.github/actions/snyk-scan@v1"
    assert scan["with"]["image_ref"] == "${{ steps.snyk_image.outputs.image_ref }}"
    assert scan["with"]["severity"] == "high"
    notification = next(step for step in steps if step["name"] == "Snyk slack notification")
    assert notification["uses"] == "ministryofjustice/hmpps-github-shared-actions/.github/actions/slack_snyk_scan_notification@v1"
    assert notification["if"] == (
        "(failure() || steps.snyk-scan.outcome == 'failure' || "
        "fromJSON(steps.snyk-scan.outputs.results_count || '0') > 0) && "
        "(vars.SECURITY_ALERTS_SLACK_CHANNEL_ID || 'NO_SLACK') != 'NO_SLACK'"
    )
    assert "continue-on-error" not in job


@pytest.mark.parametrize("variant", VARIANTS, ids=[f"{row[0]}-{row[3]}" for row in VARIANTS])
@pytest.mark.parametrize("event,ref,publish,version,dry_run", [
    ("push", "refs/heads/main", True, "", False),
    ("schedule", "refs/heads/main", True, "", False),
    ("pull_request", "refs/pull/123/merge", False, "", False),
    ("workflow_dispatch", "refs/heads/main", True, "", False),
    ("workflow_dispatch", "refs/heads/feature", False, "", False),
    ("workflow_dispatch", "refs/tags/v1.0.0", True, "1.0.0", False),
    ("workflow_dispatch", "refs/heads/main", False, "", True),
])
def test_event_decisions_and_scan_references(host, documents, tmp_path, variant,
                                           event, ref, publish, version, dry_run):
    steps = documents["build-docker-image"]["jobs"]["build"]["steps"]
    build = next(step for step in steps if step.get("id") == "build_image")["with"]
    resolve = next(step for step in steps if step.get("id") == "snyk_image")
    image_digest = "sha256:" + "a" * 64
    context = {
        "github": {"ref": ref, "event_name": event, "repository_owner": "ministryofjustice"},
        "inputs": {
            "image_name": variant[0], "tag_prefix": variant[3], "registry": "ghcr.io",
            "release_version": version, "release_digest": "", "dry_run": dry_run,
        },
        "steps": {
            "meta": {"outputs": {"tags": "legacy-tags"}},
            "release_meta": {"outputs": {"tags": "candidate-tags"}},
            "build_image": {"outputs": {"digest": image_digest}},
        },
        "expressions": {
            **{name: build[name] for name in ("push", "load", "platforms", "tags")},
            **{f"env_{name}": value for name, value in resolve["env"].items()},
        },
    }
    evaluator = """
      const data = JSON.parse(process.argv[1]);
      const format = (pattern, ...args) => pattern.replace(/\\{(\\d+)\\}/g, (_, i) => args[i]);
      const result = Object.fromEntries(Object.entries(data.expressions).map(([key, value]) => [
        key, new Function('github', 'inputs', 'steps', 'format',
          'return (' + value.slice(4, -3) + ')')(data.github, data.inputs, data.steps, format)
      ]));
      process.stdout.write(JSON.stringify(result));
    """
    evaluated = host.run("node -e %s %s", evaluator, json.dumps(context))
    assert evaluated.rc == 0, evaluated.stderr
    result = json.loads(evaluated.stdout)
    assert result["push"] is publish
    assert result["load"] is not publish
    assert result["platforms"] == ("linux/amd64,linux/arm64" if publish else "linux/amd64")
    local = f"snyk-scan:{variant[0]}-{variant[3]}"
    assert result["tags"] == ("candidate-tags" if version else "legacy-tags" if publish else local)
    output = tmp_path / "output"
    environment = {name[4:]: str(value).lower() if isinstance(value, bool) else value
                   for name, value in result.items() if name.startswith("env_")}
    command = "env GITHUB_OUTPUT=%s " + " ".join(f"{name}=%s" for name in environment) + " bash -e -c %s"
    executed = host.run(command, str(output), *environment.values(), resolve["run"])
    assert executed.rc == 0, executed.stdout + executed.stderr
    repository = f"ghcr.io/ministryofjustice/hmpps-{variant[0]}"
    reference = f"{repository}@{image_digest}" if version else f"{repository}:{variant[3]}" if publish else local
    assert host.file(str(output)).content_string == f"image_ref={reference}\n"


def test_release_permissions_triggers_and_promotion_barrier(documents):
    release = documents["release"]
    assert "push" not in events(release)
    assert events(release)["workflow_run"]["branches"] == ["main"]
    assert release["concurrency"] == {"group": "semantic-release", "cancel-in-progress": False}
    job = release["jobs"]["release"]
    assert job["permissions"] == {"contents": "write", "actions": "write", "packages": "read"}
    for guard in ("conclusion == 'success'", "event == 'push'", "head_repository.full_name == github.repository",
                  "ENABLE_IMAGE_RELEASES == 'true'"):
        assert guard in job["if"]
    caller = documents["build-images"]["jobs"]
    assert caller["release-context"]["if"] == "github.event_name == 'workflow_dispatch' && inputs.release_version != ''"
    promotion = caller["promote-release"]
    assert set(promotion["needs"]) == {"build-scan-push", "release-context"}
    assert promotion["if"] == "${{ success() && needs.release-context.result == 'success' }}"
    assert promotion["concurrency"] == {"group": "image-release-promotion", "cancel-in-progress": False}
    assert promotion["concurrency"]["group"] != release["concurrency"]["group"]
    assert caller["validate"]["permissions"] == {"contents": "read"}
    context_steps = caller["release-context"]["steps"]
    checkout = next(step for step in context_steps if step.get("uses", "").startswith("actions/checkout@"))
    assert checkout["with"]["ref"] == "main"
    assert context_steps[0]["env"]["ENABLED"] == "${{ vars.ENABLE_IMAGE_RELEASES }}"


def test_missing_release_metadata_fails_instead_of_falling_back_to_a_local_tag(host, documents):
    steps = documents["build-docker-image"]["jobs"]["build"]["steps"]
    guard = next(step for step in steps if step["name"] == "Validate release candidate metadata")
    assert guard["if"] == "inputs.release_version != '' && inputs.release_digest == ''"
    command = (
        "env REGISTRY=ghcr.io OWNER=ministryofjustice IMAGE_NAME=node TAG_PREFIX=24-alpine "
        "VERSION=1.0.0 GITHUB_RUN_ID=123 GITHUB_RUN_ATTEMPT=1 TAGS=%s bash -e -c %s"
    )
    valid = "ghcr.io/ministryofjustice/hmpps-node:24-alpine-candidate-1.0.0-123-1"
    assert host.run(command, valid, guard["run"]).rc == 0
    assert host.run(command.replace("OWNER=ministryofjustice", "OWNER=MinistryOfJustice"),
                    valid, guard["run"]).rc == 0
    failed = host.run(command, "", guard["run"])
    assert failed.rc != 0
    assert "::error::" in failed.stdout
