use std::cell::RefCell;
use std::sync::{Arc, Mutex};

use lore::{Error, Index, Result, Snapshot};
use napi::bindgen_prelude::{AsyncTask, Either};
use napi_derive::napi;
use serde_json::Value;

use crate::{Outcome, Output, Worker, adapter, schedule};

#[derive(Clone)]
enum Source {
    Current(Index),
    Pinned(Arc<Mutex<Snapshot>>),
}

#[napi]
pub struct Reader {
    // Only touched on the JS thread. napi-rs can retain shared borrows until
    // task completion, so close must not require exclusive access to Reader.
    source: RefCell<Option<Source>>,
}

fn reader(source: Source) -> Output {
    Either::A(Reader {
        source: RefCell::new(Some(source)),
    })
}

fn open(path: String) -> Result<Output> {
    Ok(reader(Source::Current(Index::open(path)?)))
}

#[napi]
pub fn open_index(path: String) -> AsyncTask<Worker> {
    schedule(move || open(path))
}

#[napi]
pub fn open_index_sync(path: String) -> Outcome {
    open(path).into()
}

#[napi]
impl Reader {
    #[napi]
    pub fn query(&self, operation: String, args: Value) -> AsyncTask<Worker> {
        // Jobs submitted before close retain their own handle, never a JS borrow.
        let source = self.source.borrow().clone();
        schedule(move || run(source.as_ref(), &operation, args))
    }

    #[napi]
    pub fn query_sync(&self, operation: String, args: Value) -> Outcome {
        run(self.source.borrow().as_ref(), &operation, args).into()
    }

    #[napi]
    pub fn close(&self) {
        self.source.take();
    }
}

fn run(source: Option<&Source>, operation: &str, args: Value) -> Result<Output> {
    let result = match source.ok_or_else(|| Error::Invalid("Closed Lore reader".into()))? {
        Source::Current(index) => {
            let snapshot = index.snapshot()?;
            if operation == "snapshot" {
                return Ok(reader(Source::Pinned(Arc::new(Mutex::new(snapshot)))));
            }
            adapter::query(&snapshot, operation, args)
        }
        Source::Pinned(snapshot) => {
            let view = snapshot
                .lock()
                .map_err(|_| Error::Storage("Snapshot lock poisoned".into()))?;
            adapter::query(&view, operation, args)
        }
    };
    result.map(Either::B)
}
