//! Optional adapters for a caller-owned Tokio runtime. All filesystem, SQLite
//! and indexing work runs on its blocking pool. No runtime is created here.
//!
//! ```no_run
//! use lore::tokio::AsyncIndex;
//!
//! # async fn example() -> lore::Result<()> {
//! let index = AsyncIndex::open(".lore/lore.db").await?;
//! let callers = index.with_snapshot(|view| {
//!     let symbol = view.resolve_symbol("run")?;
//!     view.callers(&symbol)
//! }).await?;
//! # Ok(())
//! # }
//! ```
use crate::{
    CancellationToken, Error, Index, IndexOptions, IndexResult, OverviewOptions, OverviewResult,
    Result, SearchOptions, SearchResult, Snapshot, storage,
};
use ::tokio::{runtime::Handle, sync::Semaphore};
use std::{
    path::Path,
    sync::{Arc, LazyLock},
};

const DEFAULT_LIMIT: usize = 4;

// Opens and builds don't yet have an index whose budget they could use.
static OPEN_AND_BUILD: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(DEFAULT_LIMIT)));

/// Read-only handle. Clones share a limit on outstanding blocking requests.
#[derive(Clone, Debug)]
pub struct AsyncIndex {
    index: Index,
    permits: Arc<Semaphore>,
}

impl AsyncIndex {
    /// Validate an existing database. Allow four concurrent reads by default.
    pub async fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::open_with_limit(path, DEFAULT_LIMIT).await
    }

    /// Like [`Self::open`], with a read limit in `1..=Semaphore::MAX_PERMITS`.
    pub async fn open_with_limit(path: impl AsRef<Path>, limit: usize) -> Result<Self> {
        if !(1..=Semaphore::MAX_PERMITS).contains(&limit) {
            return Err(Error::Invalid("Invalid concurrent read limit".into()));
        }
        let path = path.as_ref().to_owned();
        let index = blocking(&OPEN_AND_BUILD, CancellationToken::new(), move |_| {
            Index::open(path)
        })
        .await?;
        Ok(Self {
            index,
            permits: Arc::new(Semaphore::new(limit)),
        })
    }

    /// Run synchronous operations against one generation on a blocking worker.
    /// The snapshot stays local to the closure; return owned data, not borrows.
    /// Dropping the future requests cancellation, but cannot preempt user code.
    pub async fn with_snapshot<T: Send + 'static>(
        &self,
        query: impl FnOnce(&Snapshot) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.with_snapshot_cancellable(CancellationToken::new(), query)
            .await
    }

    /// Also accept an explicit cancellation signal. Cancellation wakes a waiter
    /// or interrupts SQLite cooperatively. Long custom loops should check a
    /// clone of `cancel` themselves.
    pub async fn with_snapshot_cancellable<T: Send + 'static>(
        &self,
        cancel: CancellationToken,
        query: impl FnOnce(&Snapshot) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let index = self.index.clone();
        blocking(&self.permits, cancel, move |token| {
            let mut view = index.snapshot()?;
            storage::interrupt_on_cancel(&mut view.db, token.clone())?;
            if token.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let result = query(&view)?;
            if token.is_cancelled() {
                return Err(Error::Cancelled);
            }
            Ok(result)
        })
        .await
    }

    pub async fn search(&self, options: impl Into<SearchOptions>) -> Result<SearchResult> {
        let options = options.into();
        self.with_snapshot(move |view| view.search(options)).await
    }

    pub async fn overview(&self, options: OverviewOptions) -> Result<OverviewResult> {
        self.with_snapshot(move |view| view.overview(options)).await
    }
}

/// Run an [`Indexer`](crate::Indexer) or [`IndexOptions`] on the blocking pool.
/// Opens and builds share four slots process-wide, separate from read limits
/// and from the indexer's own tool concurrency. Dropping the future requests
/// cancellation of just this build; it cannot undo publication. To wait for
/// cleanup, cancel the configured token and await the result instead.
pub async fn index_codebase(options: impl Into<IndexOptions>) -> Result<IndexResult> {
    let mut options = options.into();
    blocking(&OPEN_AND_BUILD, options.cancel.clone(), move |token| {
        options.cancel = token;
        crate::index_codebase(options)
    })
    .await
}

struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

async fn blocking<T: Send + 'static>(
    permits: &Arc<Semaphore>,
    cancel: CancellationToken,
    work: impl FnOnce(CancellationToken) -> Result<T> + Send + 'static,
) -> Result<T> {
    let runtime = Handle::try_current().map_err(|e| Error::Task(e.to_string()))?;
    let permit = ::tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(Error::Cancelled),
        permit = permits.clone().acquire_owned() => permit.expect("private semaphore is never closed"),
    };
    // A caller may reuse the same cancellation token across independent jobs.
    let token = cancel.child();
    let _guard = CancelOnDrop(token.clone());
    runtime
        .spawn_blocking(move || {
            // Dropping the waiting future detaches the job, not its permit.
            let _permit = permit;
            if token.is_cancelled() {
                return Err(Error::Cancelled);
            }
            work(token)
        })
        .await
        .map_err(|e| Error::Task(e.to_string()))?
}
