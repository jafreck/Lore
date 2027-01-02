use std::sync::Arc;

use lore::CancellationToken;
use napi::bindgen_prelude::{AsyncTask, Either};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde_json::Value;

use crate::adapter::{data, decode, options};
use crate::{Worker, schedule};

#[derive(Default)]
#[napi]
pub struct Cancellation(pub(crate) CancellationToken);

#[napi]
impl Cancellation {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[napi]
    pub fn cancel(&self) {
        self.0.cancel();
    }
}

type Progress = ThreadsafeFunction<Option<String>, (), Option<String>, napi::Status, false>;

#[napi]
pub fn build_index(
    input: Value,
    cancellation: &Cancellation,
    progress: Option<Progress>,
) -> AsyncTask<Worker> {
    let token = cancellation.0.clone();
    let progress = progress.map(Arc::new);
    schedule(move || {
        let result = decode(input).and_then(options).and_then(|mut options| {
            options.cancel = token;
            if let Some(callback) = progress.clone() {
                options.on_progress = Some(Arc::new(move |event| {
                    callback.call(
                        Some(event.to_string()),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }));
            }
            lore::index_codebase(options)
        });
        // The progress queue and libuv task completion can arrive in either order.
        if let Some(callback) = progress {
            callback.call(None, ThreadsafeFunctionCallMode::NonBlocking);
        }
        data(result?).map(Either::B)
    })
}
