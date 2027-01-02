#![cfg(feature = "tokio")]

use lore::tokio::{AsyncIndex, index_codebase};
use lore::{CancellationToken, Error, IndexOptions, Indexer, Progress, Snapshot};
use std::{path::Path, sync::Mutex, time::Duration};
use tokio::sync::{mpsc, oneshot};

fn golden(path: &Path) -> Indexer {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/golden/ts-demo");
    Indexer::precomputed(&root)
        .scip_file(root.join("index.scip"))
        .db_path(path)
}

#[tokio::test]
async fn golden_queries_and_structured_errors() -> lore::Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("index.db");
    assert!(matches!(
        AsyncIndex::open(&path).await,
        Err(Error::Schema(_))
    ));
    assert!(!path.exists());
    for limit in [0, usize::MAX] {
        assert!(matches!(
            AsyncIndex::open_with_limit(&path, limit).await,
            Err(Error::Invalid(_))
        ));
    }

    let build = index_codebase(IndexOptions::from(golden(&path))).await?;
    let index = AsyncIndex::open(&path).await?;
    let hit = &index.search("JwtAuth::verify").await?.symbols[0];
    let id = hit.id.clone();
    let (symbol, callees) = index
        .with_snapshot(move |view| {
            let symbol = view.resolve_symbol(id)?;
            let callees = view.callees(&symbol)?;
            Ok((symbol, callees))
        })
        .await?;
    assert_eq!(symbol.id, hit.id);
    assert_eq!(callees.edges[0].target_name, "validateFormat");
    assert!(matches!(
        index.with_snapshot(|view| view.resolve_symbol("verify")).await,
        Err(Error::Ambiguous { candidates, .. }) if candidates.len() == 2
    ));
    assert!(matches!(
        index.with_snapshot::<()>(|_| panic!("test panic")).await,
        Err(Error::Task(_))
    ));
    assert_eq!(
        index.overview(Default::default()).await?.symbols,
        build.symbols
    );
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn pinned_snapshot_survives_replacement() -> lore::Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("index.db");
    let build = index_codebase(golden(&path)).await?;
    let index = AsyncIndex::open(&path).await?;
    let reader = index.clone();
    let (started, ready) = oneshot::channel();
    let (resume, wait) = std::sync::mpsc::channel();
    let task = tokio::spawn(async move {
        reader
            .with_snapshot(move |view| {
                let before = view.status()?.symbols;
                let options = lore::DependencyOptions::default().kinds([lore::EdgeKind::Call]);
                let graph = view.dependency_graph(&lore::Projection::File, &options)?;
                let digest = view.snapshot_fingerprint()?;
                started.send(()).unwrap();
                wait.recv_timeout(Duration::from_secs(10)).unwrap();
                assert_eq!(view.snapshot_fingerprint()?, digest);
                let edge = &graph.edges()[0];
                let mut count = 0;
                view.scan_dependency_evidence(
                    &lore::Projection::File,
                    &options,
                    &lore::Endpoint::Vertex(edge.from.clone()),
                    &lore::Endpoint::Vertex(edge.to.clone()),
                    1,
                    |batch| {
                        count += batch.len();
                        Ok(std::ops::ControlFlow::Continue(()))
                    },
                )?;
                assert_eq!(count, 1);
                Ok((before, view.status()?.symbols))
            })
            .await
    });
    ready.await.unwrap();
    index_codebase(Indexer::precomputed(dir.path()).db_path(path)).await?;
    resume.send(()).unwrap();
    assert_eq!(index.with_snapshot(Snapshot::status).await?.symbols, 0);
    let replacement = index
        .with_snapshot(|view| view.dependency_graph(&lore::Projection::File, &Default::default()))
        .await?;
    assert_eq!(replacement.total().weight, 0);
    assert_eq!(task.await.unwrap()?, (build.symbols, build.symbols));
    Ok(())
}

#[tokio::test]
async fn cancellation_interrupts_sqlite_inside_the_closure() -> lore::Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let build = index_codebase(golden(&dir.path().join("index.db"))).await?;
    let index = AsyncIndex::open(build.db_path).await?;
    let cancel = CancellationToken::new();
    let result = index
        .with_snapshot_cancellable(cancel.clone(), move |view| {
            let ids = vec![view.resolve_symbol("JwtAuth")?.id; 1024];
            cancel.cancel();
            // The statement itself must stop, not just the surrounding future.
            assert!(matches!(view.symbols_by_id(&ids), Err(Error::Cancelled)));
            Ok(())
        })
        .await;
    assert!(matches!(result, Err(Error::Cancelled)));
    assert_eq!(
        index.with_snapshot(Snapshot::status).await?.symbols,
        build.symbols
    );
    Ok(())
}

#[test]
fn clones_hold_permits_until_detached_workers_finish() -> lore::Result<()> {
    tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(2)
        .build()?
        .block_on(async {
            let dir = tempfile::tempdir_in(".")?;
            let build = index_codebase(golden(&dir.path().join("index.db"))).await?;
            let index = AsyncIndex::open_with_limit(build.db_path, 1).await?;
            let reader = index.clone();
            let shared = CancellationToken::new();
            let signal = shared.clone();
            let (started, ready) = oneshot::channel();
            let (resume, wait) = std::sync::mpsc::channel();
            let task = tokio::spawn(async move {
                reader
                    .with_snapshot_cancellable(signal, move |_| {
                        started.send(()).unwrap();
                        wait.recv_timeout(Duration::from_secs(10)).unwrap();
                        Ok(())
                    })
                    .await
            });
            ready.await.unwrap();
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            assert!(!shared.is_cancelled());

            let queued = CancellationToken::new();
            let request = index.with_snapshot_cancellable(queued.clone(), Snapshot::status);
            tokio::pin!(request);
            // Poll the request first. The second blocking thread must remain
            // available for unrelated work, not run or wait on this request.
            tokio::select! {
                biased;
                _ = &mut request => panic!("read limit bypassed"),
                probe = async { tokio::task::spawn_blocking(|| ()).await } => probe.unwrap(),
            }
            queued.cancel();
            assert!(matches!(request.await, Err(Error::Cancelled)));
            resume.send(()).unwrap();
            let status = index
                .with_snapshot_cancellable(shared, Snapshot::status)
                .await?;
            assert_eq!(status.symbols, build.symbols);
            Ok(())
        })
}

#[tokio::test]
async fn dropping_a_build_stops_publication_without_cancelling_siblings() -> lore::Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("index.db");
    let shared = CancellationToken::new();
    let build = golden(&path).cancellation_token(shared.clone());
    let (events, mut progress) = mpsc::unbounded_channel();
    let (resume, wait) = std::sync::mpsc::channel();
    let wait = Mutex::new(wait);
    let task = tokio::spawn(index_codebase(build.clone().on_progress(move |event| {
        events.send(event).unwrap();
        if matches!(event, Progress::Finalizing { .. }) {
            wait.lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .unwrap();
        }
    })));
    while !matches!(progress.recv().await.unwrap(), Progress::Finalizing { .. }) {}
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    resume.send(()).unwrap();
    // Channel closure means even the detached worker has dropped its options.
    assert_eq!(progress.recv().await, None);
    assert!(!path.exists());
    assert!(!shared.is_cancelled());
    assert!(index_codebase(build.clone()).await?.symbols > 0);
    shared.cancel();
    assert!(matches!(index_codebase(build).await, Err(Error::Cancelled)));
    Ok(())
}
