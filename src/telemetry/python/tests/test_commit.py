"""The running commit on the resource as ``vcs.ref.head.revision`` (CONVENTIONS.md § The commit)."""

from __future__ import annotations

from typing import Any

import pytest

from ratel_ai_telemetry import COMMIT_ENV_VARS, VCS_REF_HEAD_REVISION
from ratel_ai_telemetry.otlp import commit_from_env, init

SHA = "0123456789abcdef0123456789abcdef01234567"


@pytest.fixture(autouse=True)
def _no_commit_env(monkeypatch: pytest.MonkeyPatch) -> None:
    # CI sets GITHUB_SHA: every test starts with no commit variable.
    for name in COMMIT_ENV_VARS:
        monkeypatch.delenv(name, raising=False)


def _resource_attributes() -> dict[str, Any]:
    handle = init(endpoint="http://localhost:4318/v1/traces")
    try:
        return dict(handle.resource.attributes)  # type: ignore[attr-defined]
    finally:
        handle.shutdown()


class TestCommitFromEnv:
    def test_reads_the_variables_in_priority_order(self) -> None:
        env = {"GITHUB_SHA": "a" * 40, "RATEL_COMMIT": "B" * 12}
        assert commit_from_env(env) == "b" * 12

    def test_skips_a_value_that_is_not_a_sha(self) -> None:
        env = {"RATEL_COMMIT": "main", "VERCEL_GIT_COMMIT_SHA": "abc1234"}
        assert commit_from_env(env) == "abc1234"

    def test_none_without_a_commit_variable(self) -> None:
        assert commit_from_env({}) is None
        assert commit_from_env({"SOURCE_VERSION": "abc123"}) is None
        assert commit_from_env({"SOURCE_VERSION": "a" * 41}) is None


class TestInitResource:
    def test_puts_the_commit_on_the_resource(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("GITHUB_SHA", SHA)
        assert _resource_attributes()[VCS_REF_HEAD_REVISION] == SHA

    def test_sends_nothing_new_without_a_commit_variable(self) -> None:
        assert VCS_REF_HEAD_REVISION not in _resource_attributes()

    def test_keeps_a_commit_the_host_set_on_its_resource(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("OTEL_RESOURCE_ATTRIBUTES", "vcs.ref.head.revision=deadbeefcafe")
        monkeypatch.setenv("GITHUB_SHA", SHA)
        assert _resource_attributes()[VCS_REF_HEAD_REVISION] == "deadbeefcafe"

    def test_ignores_a_value_that_is_not_a_sha(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("RATEL_COMMIT", "not-a-commit")
        assert VCS_REF_HEAD_REVISION not in _resource_attributes()


def test_constants_match_the_pin() -> None:
    assert VCS_REF_HEAD_REVISION == "vcs.ref.head.revision"
    assert COMMIT_ENV_VARS == (
        "RATEL_COMMIT",
        "GITHUB_SHA",
        "VERCEL_GIT_COMMIT_SHA",
        "RENDER_GIT_COMMIT",
        "RAILWAY_GIT_COMMIT_SHA",
        "HEROKU_SLUG_COMMIT",
        "SOURCE_VERSION",
    )
