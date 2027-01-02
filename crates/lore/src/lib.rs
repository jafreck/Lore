//! Batch indexing and read-only queries over portable SCIP snapshots.
pub mod analysis;
mod community;
mod discovery;
mod domain;
mod ingest;
mod pipeline;
mod query;
mod runner;
mod storage;
#[cfg(feature = "tokio")]
pub mod tokio;

pub use analysis::*;
pub use community::*;
pub use domain::*;
pub use pipeline::{Indexer, index_codebase};
pub use query::*;
pub use runner::*;
pub use storage::{Index, Snapshot};

use discovery::ensure_file;
use pipeline::{ScipInput, read_scip};
use sha2::{Digest, Sha256};

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

// Directory summaries and unit roots use linguistic ordering, unlike stored paths.
fn path_order(a: &str, b: &str) -> std::cmp::Ordering {
    static COLLATOR: std::sync::LazyLock<icu_collator::CollatorBorrowed<'static>> =
        std::sync::LazyLock::new(|| {
            icu_collator::Collator::try_new(Default::default(), Default::default())
                .expect("compiled root collation data")
        });
    COLLATOR.compare(a, b).then_with(|| a.cmp(b))
}

fn tokens(text: &str) -> String {
    let mut words = Vec::new();
    for part in text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
    {
        let bytes = part.as_bytes();
        let mut start = 0;
        for i in 1..=bytes.len() {
            if i == bytes.len()
                || (bytes[i].is_ascii_uppercase()
                    && (!bytes[i - 1].is_ascii_uppercase()
                        || bytes.get(i + 1).is_some_and(u8::is_ascii_lowercase)))
            {
                let word = part[start..i].to_ascii_lowercase();
                if !words.contains(&word) {
                    words.push(word);
                }
                start = i;
            }
        }
    }
    words.join(" ")
}
