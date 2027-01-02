use super::catalog::Selection;
use super::ownership::Owners;
use super::*;
use crate::Snapshot;
use rusqlite::types::ValueRef;
use sha2::{Digest, Sha256};

pub(super) fn analysis(
    projection: Option<&Projection>,
    owners: &Owners,
    scope: &Option<Selection>,
    kinds: &BTreeSet<EdgeKind>,
    graph: &DependencyGraph,
) -> Result<String> {
    let mut hash = Sha256::new();
    serde_json::to_writer(
        &mut hash,
        &("analysis-v1", projection, owners, scope, kinds, graph),
    )?;
    Ok(format!("analysis-v1:{:x}", hash.finalize()))
}

impl Snapshot {
    /// Structural facts only, not a freshness check or authenticity guarantee.
    pub fn snapshot_fingerprint(&self) -> Result<String> {
        let mut hash = Sha256::new();
        hash.update(b"snapshot-v1");
        let facts = [
            "SELECT id,root_path,ecosystem,manifest_path,manifest_hash,status FROM units ORDER BY id",
            "SELECT path,language,unit_id,hash,line_count,scip_indexed FROM files ORDER BY path",
            "SELECT id,scip_id,file_path,name,qualified_name,kind,parent_id,start_line,start_col,end_line,end_col,selection_line,selection_col,is_exported FROM symbols ORDER BY id",
            "SELECT source_file,line,col,source_id,target_id,kind,roles,target_name,target_scip_id FROM edges ORDER BY 1,2,3,4,5,6,7,8,9",
            "SELECT source_file,target_file,raw_specifier,external_package,line FROM file_imports ORDER BY 1,2,3,4,5",
            "SELECT id,parent_id,level,kind FROM communities ORDER BY id",
            "SELECT community_id,file_path,symbol_id FROM community_members ORDER BY 1,2,3",
            "SELECT parent_id,from_id,to_id,weight FROM community_edges ORDER BY 1,2,3",
        ];
        for (i, sql) in facts.iter().enumerate() {
            self.check_cancelled()?;
            hash.update([0xff, i as u8]);
            let mut stmt = self.db.prepare(sql)?;
            let columns = stmt.column_count();
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                self.check_cancelled()?;
                hash.update([0xfe]);
                for col in 0..columns {
                    match row.get_ref(col)? {
                        ValueRef::Null => hash.update([0]),
                        ValueRef::Integer(n) => {
                            hash.update([1]);
                            hash.update(n.to_be_bytes());
                        }
                        ValueRef::Text(s) => {
                            hash.update([2]);
                            hash.update((s.len() as u64).to_be_bytes());
                            hash.update(s);
                        }
                        _ => return Err(Error::Storage("Unexpected structural field type".into())),
                    }
                }
            }
        }
        Ok(format!("snapshot-v1:{:x}", hash.finalize()))
    }
}
