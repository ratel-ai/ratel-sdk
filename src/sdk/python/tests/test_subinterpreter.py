"""One interpreter per process: the native module's static data is not isolated."""

import subprocess
import sys

import pytest

# argv[1] is LOAD. It runs one time for each name in argv[2:], in that interpreter.
MAIN = """
import sys

try:
    import _interpreters as interpreters  # Python 3.13 and later
    sub, run = interpreters.create("legacy"), interpreters.exec
except ImportError:
    import _xxsubinterpreters as interpreters
    sub, run = interpreters.create(isolated=False), interpreters.run_string

load = f"import sys; sys.path[:] = {sys.path!r}" + sys.argv[1]
for name in sys.argv[2:]:
    exec(load) if name == "main" else run(sub, load)
"""

LOAD = """
try:
    from ratel_ai import _native
except ImportError as error:
    print(error, flush=True)
else:
    print("loaded", flush=True)
"""


REFUSED = "ratel_ai._native does not support subinterpreters"

pytestmark = pytest.mark.skipif(
    sys.implementation.name != "cpython", reason="CPython has subinterpreters"
)


def test_a_subinterpreter_cannot_load_the_native_module_after_the_main_one() -> None:
    main, sub, main_again = load_in("main", "sub", "main")
    assert (main, main_again) == ("loaded", "loaded")
    assert sub.startswith(REFUSED)


def test_a_subinterpreter_loads_the_native_module_before_the_main_one() -> None:
    sub, main = load_in("sub", "main")
    if sys.version_info >= (3, 13) and sys.platform != "win32":
        assert sub.startswith(REFUSED)
        assert main == "loaded"
    else:  # the first interpreter keeps the module
        assert sub == "loaded"
        assert main.startswith(REFUSED)


def load_in(*order: str) -> list[str]:
    done = subprocess.run(
        [sys.executable, "-c", MAIN, LOAD, *order], capture_output=True, text=True
    )
    assert done.returncode == 0, done.stderr
    return done.stdout.splitlines()
