use super::*;
use crate::CancellationToken;

impl DependencyGraph {
    fn index(&self, id: &VertexId) -> Result<usize> {
        self.nodes
            .binary_search_by(|n| n.id.cmp(id))
            .map_err(|_| Error::Invalid(format!("Unknown vertex: {id:?}")))
    }

    pub fn node(&self, id: &VertexId) -> Result<&DependencyNode> {
        Ok(&self.nodes[self.index(id)?])
    }

    pub fn direct_dependencies(&self, id: &VertexId) -> Result<&[VertexId]> {
        Ok(&self.node(id)?.dependencies)
    }

    pub fn direct_dependents(&self, id: &VertexId) -> Result<&[VertexId]> {
        Ok(&self.node(id)?.dependents)
    }

    fn reachable(&self, id: &VertexId, reverse: bool) -> Result<Vec<VertexId>> {
        let start = self.index(id)?;
        let mut seen = vec![false; self.nodes.len()];
        seen[start] = true;
        let mut stack = vec![start];
        while let Some(i) = stack.pop() {
            let node = &self.nodes[i];
            for next in if reverse {
                &node.dependents
            } else {
                &node.dependencies
            } {
                let j = self.index(next)?;
                if !seen[j] {
                    seen[j] = true;
                    stack.push(j);
                }
            }
        }
        seen[start] = false;
        Ok(self
            .nodes
            .iter()
            .zip(seen)
            .filter(|(_, found)| *found)
            .map(|(n, _)| n.id.clone())
            .collect())
    }

    pub fn transitive_dependents(&self, id: &VertexId) -> Result<Vec<VertexId>> {
        self.reachable(id, true)
    }
    pub fn transitive_dependencies(&self, id: &VertexId) -> Result<Vec<VertexId>> {
        self.reachable(id, false)
    }
    pub fn dependents_of(&self, group: &str) -> Result<Vec<VertexId>> {
        self.transitive_dependents(&VertexId::Group(group.try_into()?))
    }
    pub fn dependencies_of(&self, group: &str) -> Result<Vec<VertexId>> {
        self.transitive_dependencies(&VertexId::Group(group.try_into()?))
    }

    pub fn strongly_connected_components(&self) -> Vec<Vec<VertexId>> {
        self.condensation().components
    }

    pub fn cyclic_components(&self) -> Vec<Vec<VertexId>> {
        self.strongly_connected_components()
            .into_iter()
            .filter(|c| c.len() > 1)
            .collect()
    }

    pub fn dependency_order(&self) -> Vec<Vec<VertexId>> {
        let dag = self.condensation();
        dag.dependency_order
            .into_iter()
            .map(|i| dag.components[i].clone())
            .collect()
    }

    pub fn condensation(&self) -> Condensation {
        self.condensation_cancellable(&CancellationToken::new())
            .expect("private token and valid graph")
    }

    /// Iterative Kosaraju passes followed by Kahn's algorithm on reversed arcs.
    pub fn condensation_cancellable(&self, cancel: &CancellationToken) -> Result<Condensation> {
        let check = || {
            if cancel.is_cancelled() {
                Err(Error::Cancelled)
            } else {
                Ok(())
            }
        };
        check()?;
        let n = self.nodes.len();
        let mut seen = vec![false; n];
        let mut order = Vec::with_capacity(n);
        for root in 0..n {
            if seen[root] {
                continue;
            }
            seen[root] = true;
            let mut stack = vec![(root, 0)];
            while let Some((i, k)) = stack.last_mut() {
                check()?;
                if let Some(next) = self.nodes[*i].dependencies.get(*k) {
                    *k += 1;
                    let j = self.index(next)?;
                    if !seen[j] {
                        seen[j] = true;
                        stack.push((j, 0));
                    }
                } else {
                    order.push(*i);
                    stack.pop();
                }
            }
        }
        let mut components = Vec::new();
        for root in order.into_iter().rev() {
            if !seen[root] {
                continue;
            }
            seen[root] = false;
            let mut members = Vec::new();
            let mut stack = vec![root];
            while let Some(i) = stack.pop() {
                check()?;
                members.push(self.nodes[i].id.clone());
                for next in &self.nodes[i].dependents {
                    let j = self.index(next)?;
                    if seen[j] {
                        seen[j] = false;
                        stack.push(j);
                    }
                }
            }
            members.sort();
            components.push(members);
        }
        components.sort();
        let mut owner = vec![0; n];
        for (i, members) in components.iter().enumerate() {
            check()?;
            for member in members {
                owner[self.index(member)?] = i;
            }
        }
        let mut edges = BTreeSet::new();
        let mut pending = vec![0; components.len()];
        let mut users = vec![Vec::new(); components.len()];
        for edge in &self.edges {
            check()?;
            let a = owner[self.index(&edge.from)?];
            let b = owner[self.index(&edge.to)?];
            if a != b && edges.insert((a, b)) {
                pending[a] += 1;
                users[b].push(a);
            }
        }
        let mut ready: BTreeSet<_> = (0..components.len()).filter(|&i| pending[i] == 0).collect();
        let mut dependency_order = Vec::new();
        while let Some(i) = ready.pop_first() {
            check()?;
            dependency_order.push(i);
            for &user in &users[i] {
                pending[user] -= 1;
                if pending[user] == 0 {
                    ready.insert(user);
                }
            }
        }
        Ok(Condensation {
            components,
            edges: edges.into_iter().collect(),
            dependency_order,
        })
    }
}
