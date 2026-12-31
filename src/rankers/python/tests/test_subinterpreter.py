"""One interpreter per process: the native module's static data is not isolated."""

import subprocess
import sys

import pytest

# argv[1] is LOAD, which runs in the first interpreter, then in a second one.
MAIN = """
import sys

try:
    import _interpreters as interpreters  # Python 3.13 and later
    second, run = interpreters.create("legacy"), interpreters.exec
except ImportError:
    import _xxsubinterpreters as interpreters
    second, run = interpreters.create(isolated=False), interpreters.run_string

load = f"import sys; sys.path[:] = {sys.path!r}" + sys.argv[1]
exec(load)
run(second, load)
exec(load)
"""

LOAD = """
try:
    from ratel_ai_rankers_plugin import _native
except ImportError as error:
    print(error, flush=True)
else:
    print("loaded", flush=True)
"""


@pytest.mark.skipif(sys.implementation.name != "cpython", reason="CPython has subinterpreters")
def test_a_second_interpreter_cannot_load_the_native_module() -> None:
    done = subprocess.run([sys.executable, "-c", MAIN, LOAD], capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    first, second, first_again = done.stdout.splitlines()
    assert (first, first_again) == ("loaded", "loaded")
    assert second.startswith("ratel_ai_rankers_plugin._native does not support subinterpreters")
