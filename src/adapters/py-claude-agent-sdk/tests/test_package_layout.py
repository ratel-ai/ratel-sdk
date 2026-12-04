"""The package root as it ships: importing it never loads Ratel's native engine."""

from __future__ import annotations

import subprocess
import sys

# A meta path finder that makes `ratel_ai._native` impossible to import, as on a slim image or a
# platform with no prebuilt wheel.
SCRIPT = """
import sys

class NoNative:
    def find_spec(self, name, path=None, target=None):
        if name == "ratel_ai._native":
            raise ModuleNotFoundError("No module named 'ratel_ai._native'")

sys.meta_path.insert(0, NoNative())
import ratel_claude_agent_sdk
assert "ratel_ai._native" not in sys.modules
print("ok")
"""


def test_the_root_imports_without_the_native_engine() -> None:
    result = subprocess.run([sys.executable, "-c", SCRIPT], capture_output=True, text=True)
    assert result.stdout.strip() == "ok", result.stderr
