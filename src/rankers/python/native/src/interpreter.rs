//! Keeps the module in one interpreter per process. Its static data (the Python
//! types and the callback threads) is shared, so a subinterpreter could get the
//! objects of another one. pyo3 did this check itself until 0.27.

use pyo3::prelude::*;

/// Fail with `ImportError` when another interpreter of this process loaded the module,
/// and in each subinterpreter on Python 3.13 and later.
#[cfg(all(
    Py_3_9,
    not(any(PyPy, GraalPy)),
    not(all(windows, Py_LIMITED_API, not(Py_3_10)))
))]
pub fn refuse_second_interpreter(module: &Bound<'_, PyModule>) -> PyResult<()> {
    use std::sync::atomic::{AtomicI64, Ordering};

    const RULE: &str = "only one interpreter of a process can load it, \
                        on Python 3.13 and later only the main one";

    // An interpreter ID is never negative.
    static FIRST: AtomicI64 = AtomicI64::new(-1);

    // SAFETY: `module` proves that this thread is attached to an interpreter.
    let current =
        unsafe { pyo3::ffi::PyInterpreterState_GetID(pyo3::ffi::PyInterpreterState_Get()) };
    if current < 0 {
        return Err(PyErr::fetch(module.py()));
    }
    // The main interpreter has the ID 0. From Python 3.13 on, only that one may load the
    // module: a subinterpreter that comes first must not block it.
    if current != 0 && module.py().version_info() >= (3, 13) {
        return Err(refusal(module, RULE));
    }
    match FIRST.compare_exchange(-1, current, Ordering::SeqCst, Ordering::SeqCst) {
        Err(first) if first != current => Err(refusal(module, RULE)),
        _ => Ok(()),
    }
}

/// The stable ABI of Python 3.9 on Windows has no interpreter ID: allow one load per process.
#[cfg(all(windows, Py_LIMITED_API, not(Py_3_10)))]
pub fn refuse_second_interpreter(module: &Bound<'_, PyModule>) -> PyResult<()> {
    use std::sync::atomic::{AtomicBool, Ordering};

    static LOADED: AtomicBool = AtomicBool::new(false);

    if LOADED.swap(true, Ordering::SeqCst) {
        return Err(refusal(
            module,
            "on Windows, a process can load it only one time",
        ));
    }
    Ok(())
}

/// PyPy and GraalPy have no subinterpreters.
#[cfg(any(PyPy, GraalPy))]
pub fn refuse_second_interpreter(_module: &Bound<'_, PyModule>) -> PyResult<()> {
    Ok(())
}

#[cfg(not(any(PyPy, GraalPy)))]
fn refusal(module: &Bound<'_, PyModule>, rule: &str) -> PyErr {
    let name = module.name().map(|n| n.to_string()).unwrap_or_default();
    pyo3::exceptions::PyImportError::new_err(format!(
        "{name} does not support subinterpreters: {rule}"
    ))
}
