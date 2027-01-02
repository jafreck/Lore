//! In-process Node-API adapter for Lore.

#[path = "../../adapter.rs"]
mod adapter;
mod indexing;
mod query;

use napi::bindgen_prelude::{AsyncTask, Either, Env, Task};
use napi_derive::napi;

pub use indexing::{Cancellation, build_index};
pub use query::{Reader, open_index, open_index_sync};

// Keep native handles intact. Encode data here rather than passing a tree
// through napi-rs's bounded serde_json::Value conversion on the JS thread.
type Output = Either<Reader, String>;

// Keep domain errors (including their payloads) separate from Node-API failures.
#[napi(object, object_from_js = false)]
pub struct Outcome {
    pub value: Option<Output>,
    pub error: Option<String>,
}

impl From<lore::Result<Output>> for Outcome {
    fn from(result: lore::Result<Output>) -> Self {
        match result {
            Ok(value) => Self {
                value: Some(value),
                error: None,
            },
            Err(err) => Self {
                value: None,
                error: Some(adapter::error(err)),
            },
        }
    }
}

type Job = Box<dyn FnOnce() -> lore::Result<Output> + Send>;

pub struct Worker(Option<Job>);

fn schedule(job: impl FnOnce() -> lore::Result<Output> + Send + 'static) -> AsyncTask<Worker> {
    AsyncTask::new(Worker(Some(Box::new(job))))
}

impl Task for Worker {
    type Output = Outcome;
    type JsValue = Outcome;

    fn compute(&mut self) -> napi::Result<Outcome> {
        let job = self.0.take().expect("Node-API runs each task once");
        Ok(job().into())
    }

    fn resolve(&mut self, _: Env, output: Outcome) -> napi::Result<Outcome> {
        Ok(output)
    }
}
