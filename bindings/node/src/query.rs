use std::cell::RefCell;
use std::ops::ControlFlow;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::sync::{Arc, Mutex, MutexGuard};

use lore::{CancellationToken, Error, Index, Result, Snapshot};
use napi::bindgen_prelude::{AsyncTask, Either};
use napi_derive::napi;
use serde_json::Value;

use crate::{Cancellation, Outcome, Output, Worker, adapter, schedule};

type Pinned = Arc<Mutex<Option<Snapshot>>>;

#[derive(Clone)]
enum Source {
    Current(Index),
    Pinned(Pinned),
}

fn lock(pinned: &Pinned) -> Result<MutexGuard<'_, Option<Snapshot>>> {
    pinned
        .lock()
        .map_err(|_| Error::Storage("Snapshot lock poisoned".into()))
}

fn busy() -> Error {
    Error::Invalid("Snapshot is busy with a batch scan".into())
}

fn closed() -> Error {
    Error::Invalid("Closed Lore reader".into())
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
    pub fn query(
        &self,
        operation: String,
        args: Value,
        cancellation: Option<&Cancellation>,
    ) -> AsyncTask<Worker> {
        // Jobs submitted before close retain their own handle, never a JS borrow.
        let source = self.source.borrow().clone();
        let token = cancellation.map(|c| c.0.clone());
        schedule(move || run(source.as_ref(), &operation, args, token))
    }

    #[napi]
    pub fn query_sync(&self, operation: String, args: Value) -> Outcome {
        run(self.source.borrow().as_ref(), &operation, args, None).into()
    }

    #[napi]
    pub fn scan(
        &self,
        operation: String,
        args: Value,
        size: u32,
        cancellation: &Cancellation,
    ) -> Scan {
        let source = self.source.borrow().clone();
        let token = cancellation.0.clone();
        let (request, demand) = sync_channel(1);
        let (batches, response) = sync_channel(1);
        let failure = batches.clone();
        // Keep the cursor on a dedicated thread. No libuv worker waits for JS,
        // even if every visitor awaits a query against another snapshot.
        let started = std::thread::Builder::new().spawn(move || {
            if demand.recv() != Ok(true) {
                return;
            }
            let result = with_scan_view(source, |view| {
                view.with_cancellation(token.clone(), |view| {
                    adapter::scan(view, &operation, args, size as usize, |batch| {
                        if token.is_cancelled() {
                            return Err(Error::Cancelled);
                        }
                        if batches.send(Ok(batch)).is_err() || demand.recv() != Ok(true) {
                            return Ok(ControlFlow::Break(()));
                        }
                        if token.is_cancelled() {
                            return Err(Error::Cancelled);
                        }
                        Ok(ControlFlow::Continue(()))
                    })
                })
            });
            // Signal completion only after returning the pinned view.
            let _ = batches.send(result.map(|()| "null".into()));
        });
        if let Err(err) = started {
            let _ = failure.send(Err(err.into()));
        }
        Scan {
            request,
            response: Arc::new(Mutex::new(response)),
        }
    }

    #[napi]
    pub fn close(&self) {
        self.source.take();
    }
}

fn run(
    source: Option<&Source>,
    operation: &str,
    args: Value,
    token: Option<CancellationToken>,
) -> Result<Output> {
    let query = |view: &mut Snapshot| {
        let read = |view: &Snapshot| adapter::query(view, operation, args);
        match token {
            Some(token) => view.with_cancellation(token, read),
            None => read(view),
        }
    };
    let result = match source.ok_or_else(closed)? {
        Source::Current(index) => {
            let mut snapshot = index.snapshot()?;
            if operation == "snapshot" {
                return Ok(reader(Source::Pinned(Arc::new(Mutex::new(Some(snapshot))))));
            }
            query(&mut snapshot)
        }
        Source::Pinned(pinned) => query(lock(pinned)?.as_mut().ok_or_else(busy)?),
    };
    result.map(Either::B)
}

fn with_scan_view(
    source: Option<Source>,
    scan: impl FnOnce(&mut Snapshot) -> Result<()>,
) -> Result<()> {
    match source.ok_or_else(closed)? {
        Source::Current(index) => scan(&mut index.snapshot()?),
        Source::Pinned(pinned) => {
            // Reserve the connection, not its lock. Reentrant reads fail fast
            // instead of waiting on a visitor that needs them to finish.
            let mut view = lock(&pinned)?.take().ok_or_else(busy)?;
            let result = scan(&mut view);
            *lock(&pinned)? = Some(view);
            result
        }
    }
}

#[napi]
pub struct Scan {
    request: SyncSender<bool>,
    response: Arc<Mutex<Receiver<Result<String>>>>,
}

#[napi]
impl Scan {
    #[napi]
    pub fn next(&self, stop: bool) -> AsyncTask<Worker> {
        let _ = self.request.try_send(!stop);
        let response = self.response.clone();
        schedule(move || receive(&response))
    }

    #[napi]
    pub fn next_sync(&self, stop: bool) -> Outcome {
        let _ = self.request.try_send(!stop);
        receive(&self.response).into()
    }
}

fn receive(response: &Mutex<Receiver<Result<String>>>) -> Result<Output> {
    response
        .lock()
        .ok()
        .and_then(|rx| rx.recv().ok())
        .ok_or_else(|| Error::Storage("Scan worker stopped".into()))?
        .map(Either::B)
}
