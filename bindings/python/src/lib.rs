//! Native Python adapter for Lore.

#[path = "../../adapter.rs"]
mod adapter;

use std::ops::ControlFlow;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use lore::{Error, Result};
use pyo3::prelude::*;
use serde::de::DeserializeOwned;

pyo3::create_exception!(_native, NativeError, pyo3::exceptions::PyException);

fn native_error(err: Error) -> PyErr {
    NativeError::new_err(adapter::error(err))
}

fn parse<T: DeserializeOwned>(args: &str) -> Result<T> {
    serde_json::from_str(args).map_err(|err| Error::Invalid(err.to_string()))
}

#[pyclass(frozen, module = "lore._native")]
struct Index(lore::Index);

#[pymethods]
impl Index {
    #[new]
    fn open(py: Python<'_>, path: PathBuf) -> PyResult<Self> {
        py.detach(|| lore::Index::open(path).map(Self).map_err(native_error))
    }

    fn snapshot(&self, py: Python<'_>) -> PyResult<Snapshot> {
        py.detach(|| {
            let view = self.0.snapshot().map_err(native_error)?;
            Ok(Snapshot(Mutex::new(Some(view))))
        })
    }
}

#[pyclass(frozen, module = "lore._native")]
struct Snapshot(Mutex<Option<lore::Snapshot>>);

fn busy() -> PyErr {
    native_error(Error::Invalid("Snapshot is running a scan".into()))
}

impl Snapshot {
    fn lock(&self) -> PyResult<std::sync::MutexGuard<'_, Option<lore::Snapshot>>> {
        self.0
            .lock()
            .map_err(|_| native_error(Error::Storage("Snapshot lock poisoned".into())))
    }
}

#[pymethods]
impl Snapshot {
    fn query(&self, py: Python<'_>, operation: &str, args: &str) -> PyResult<String> {
        py.detach(|| {
            let input = parse(args).map_err(native_error)?;
            let view = self.lock()?;
            adapter::query(view.as_ref().ok_or_else(busy)?, operation, input).map_err(native_error)
        })
    }

    fn scan(&self, py: Python<'_>, operation: &str, args: &str, visit: Py<PyAny>) -> PyResult<()> {
        py.detach(|| {
            let (filter, size) = parse(args).map_err(native_error)?;
            // Never hold a lock across Python callbacks. Reentrant requests on
            // this connection fail promptly instead of deadlocking.
            let view = self.lock()?.take().ok_or_else(busy)?;
            let mut failure = None;
            let mut deliver = |batch: String| {
                let result = Python::attach(|py| visit.call1(py, (batch,))?.extract::<bool>(py));
                Ok(match result {
                    Ok(true) => ControlFlow::Continue(()),
                    Ok(false) => ControlFlow::Break(()),
                    Err(err) => {
                        failure = Some(err);
                        ControlFlow::Break(())
                    }
                })
            };
            let result = match operation {
                "symbols" => adapter::decode(filter).and_then(|opts| {
                    view.scan_symbols(opts, size, |batch| deliver(adapter::data(batch)?))
                }),
                "edges" => adapter::decode(filter).and_then(|opts| {
                    view.scan_edges(opts, size, |batch| deliver(adapter::data(batch)?))
                }),
                _ => Err(Error::Invalid("Unknown scan".into())),
            };
            *self.lock()? = Some(view);
            if let Some(err) = failure {
                return Err(err);
            }
            result.map_err(native_error)
        })
    }
}

#[pyclass(frozen, module = "lore._native")]
struct CancellationToken(lore::CancellationToken);

#[pymethods]
impl CancellationToken {
    #[new]
    fn new() -> Self {
        Self(lore::CancellationToken::new())
    }

    fn cancel(&self) {
        self.0.cancel();
    }

    fn is_cancelled(&self) -> bool {
        self.0.is_cancelled()
    }
}

#[pyfunction]
fn build_index(
    py: Python<'_>,
    args: &str,
    token: &CancellationToken,
    progress: Option<Py<PyAny>>,
) -> PyResult<String> {
    py.detach(|| {
        let mut options = parse(args)
            .and_then(adapter::options)
            .map_err(native_error)?;
        options.cancel = token.0.clone();
        let mut failure = Arc::new(OnceLock::new());
        if let Some(callback) = progress {
            let failure = failure.clone();
            let cancel = options.cancel.clone();
            options.on_progress = Some(Arc::new(move |event| {
                if failure.get().is_some() {
                    return;
                }
                let result = adapter::data(event)
                    .map_err(native_error)
                    .and_then(|json| Python::attach(|py| callback.call1(py, (json,))));
                if let Err(err) = result {
                    let _ = failure.set(err);
                    cancel.cancel();
                }
            }));
        }
        let result = lore::index_codebase(options);
        // The synchronous pipeline drops its callback before returning.
        if let Some(err) = Arc::get_mut(&mut failure).and_then(OnceLock::take) {
            return Err(err);
        }
        result.and_then(adapter::data).map_err(native_error)
    })
}

#[pymodule]
fn _native(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_class::<Index>()?;
    module.add_class::<Snapshot>()?;
    module.add_class::<CancellationToken>()?;
    module.add("NativeError", module.py().get_type::<NativeError>())?;
    module.add_function(wrap_pyfunction!(build_index, module)?)
}
