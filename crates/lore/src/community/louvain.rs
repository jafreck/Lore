//! Connected Louvain clustering. Rows are traversed in vertex order so both
//! floating-point accumulation and equal-gain moves are reproducible.

use std::collections::{BTreeMap, VecDeque};

const EPS: f64 = 1e-12;
const MAX_LOCAL_PASSES: usize = 20;
const MAX_MACRO_ITERS: usize = 16;

pub(super) struct Graph {
    offsets: Vec<usize>,
    adjacency: Vec<(usize, f64)>,
    loops: Vec<f64>,
    degrees: Vec<f64>,
    two_m: f64,
}

pub(super) struct Partition {
    pub ids: Vec<usize>,
    pub count: usize,
}

impl Graph {
    pub fn new(n: usize, edges: impl IntoIterator<Item = (usize, usize, f64)>) -> Self {
        let mut rows = vec![BTreeMap::<usize, f64>::new(); n];
        let mut loops = vec![0.0; n];
        for (u, v, weight) in edges {
            if weight <= 0.0 {
                continue;
            }
            if u == v {
                loops[u] += weight;
            } else {
                *rows[u].entry(v).or_default() += weight;
                *rows[v].entry(u).or_default() += weight;
            }
        }
        let mut offsets = Vec::with_capacity(n + 1);
        let mut adjacency = Vec::with_capacity(rows.iter().map(BTreeMap::len).sum());
        let mut degrees = Vec::with_capacity(n);
        let mut two_m = 0.0;
        for (u, row) in rows.into_iter().enumerate() {
            offsets.push(adjacency.len());
            let mut degree = 2.0 * loops[u];
            for (v, weight) in row {
                degree += weight;
                adjacency.push((v, weight));
            }
            degrees.push(degree);
            two_m += degree;
        }
        offsets.push(adjacency.len());
        Self {
            offsets,
            adjacency,
            loops,
            degrees,
            two_m,
        }
    }

    fn neighbors(&self, u: usize) -> &[(usize, f64)] {
        &self.adjacency[self.offsets[u]..self.offsets[u + 1]]
    }

    /// Keep intra-community mass between Louvain iterations, but drop it when
    /// starting a new level of the visible hierarchy.
    pub fn aggregate(&self, partition: &Partition, keep_loops: bool) -> Self {
        let ids = &partition.ids;
        let edges = ids.iter().enumerate().flat_map(|(u, &a)| {
            let own = keep_loops.then_some((a, a, self.loops[u]));
            own.into_iter()
                .chain(self.neighbors(u).iter().filter_map(move |&(v, w)| {
                    let b = ids[v];
                    (v > u && (a != b || keep_loops)).then_some((a, b, w))
                }))
        });
        Self::new(partition.count, edges)
    }

    pub fn cluster(&self, gamma: f64) -> Partition {
        let n = self.degrees.len();
        let mut result = Partition {
            ids: (0..n).collect(),
            count: n,
        };
        let mut coarser = None;
        for _ in 0..MAX_MACRO_ITERS {
            let graph = coarser.as_ref().unwrap_or(self);
            if result.count <= 1 || graph.two_m <= 0.0 {
                break;
            }
            let mut groups: Vec<_> = (0..result.count).collect();
            if !graph.move_nodes(&mut groups, gamma) {
                break;
            }
            let components = graph.connected_components(&groups);
            if components.count >= result.count {
                break;
            }
            // Component IDs are dense in first-occurrence order at every step.
            for id in &mut result.ids {
                *id = components.ids[*id];
            }
            result.count = components.count;
            if result.count == 1 {
                break;
            }
            coarser = Some(graph.aggregate(&components, true));
        }
        result
    }

    fn move_nodes(&self, group: &mut [usize], gamma: f64) -> bool {
        let n = group.len();
        let mut total = self.degrees.clone();
        let mut sizes = vec![1usize; n];
        let mut empty = Vec::new();
        let mut queue: VecDeque<_> = (0..n).collect();
        let mut queued = vec![true; n];
        let mut weights = vec![0.0; n];
        let mut touched = Vec::new();
        let mut moved = false;
        for _ in 0..n * MAX_LOCAL_PASSES {
            let Some(u) = queue.pop_front() else { break };
            queued[u] = false;
            let neighbors = self.neighbors(u);
            if neighbors.is_empty() {
                continue;
            }
            for &(v, weight) in neighbors {
                let c = group[v];
                if weights[c] == 0.0 {
                    touched.push(c);
                }
                weights[c] += weight;
            }
            let old = group[u];
            let degree = self.degrees[u];
            let remaining = total[old] - degree;
            let old_weight = weights[old];
            let mut best = old;
            let mut best_gain = 0.0;
            for c in touched.drain(..) {
                let weight = std::mem::take(&mut weights[c]);
                if c == old {
                    continue;
                }
                let gain =
                    (weight - old_weight) - gamma * degree * (total[c] - remaining) / self.two_m;
                if gain > best_gain + EPS
                    || ((gain - best_gain).abs() <= EPS && gain > EPS && c < best)
                {
                    best_gain = gain;
                    best = c;
                }
            }
            if sizes[old] > 1
                && !empty.is_empty()
                && -old_weight + gamma * degree * remaining / self.two_m > best_gain + EPS
            {
                best = empty.pop().unwrap();
            }
            if best == old {
                continue;
            }
            moved = true;
            group[u] = best;
            total[old] = remaining;
            sizes[old] -= 1;
            if sizes[old] == 0 {
                empty.push(old);
            }
            total[best] += degree;
            sizes[best] += 1;
            for &(v, _) in neighbors {
                if group[v] != best && !queued[v] {
                    queue.push_back(v);
                    queued[v] = true;
                }
            }
        }
        moved
    }

    // Moving a bridge vertex may have split its previous community.
    fn connected_components(&self, group: &[usize]) -> Partition {
        let mut ids = vec![usize::MAX; group.len()];
        let mut count = 0;
        let mut queue = VecDeque::new();
        for start in 0..group.len() {
            if ids[start] != usize::MAX {
                continue;
            }
            queue.push_back(start);
            ids[start] = count;
            while let Some(u) = queue.pop_front() {
                for &(v, _) in self.neighbors(u) {
                    if ids[v] == usize::MAX && group[v] == group[start] {
                        ids[v] = count;
                        queue.push_back(v);
                    }
                }
            }
            count += 1;
        }
        Partition { ids, count }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parallel_edges_and_loop_mass() {
        let graph = Graph::new(3, [(0, 1, 2.), (1, 0, 3.), (0, 0, 4.), (1, 2, -1.)]);
        assert_eq!(graph.neighbors(0), [(1, 5.)]);
        assert_eq!(graph.degrees, [13., 5., 0.]);
        let groups = Partition {
            ids: vec![0, 0, 1],
            count: 2,
        };
        assert_eq!(graph.aggregate(&groups, true).two_m, 18.);
        assert_eq!(graph.aggregate(&groups, false).two_m, 0.);
    }

    #[test]
    fn weak_bridge_and_disconnected_components() {
        let mut edges = vec![(3, 4, 0.5)];
        for base in [0, 4] {
            for u in base..base + 4 {
                for v in u + 1..base + 4 {
                    edges.push((u, v, 5.0));
                }
            }
        }
        let graph = Graph::new(9, edges);
        assert_eq!(graph.cluster(1.5).ids, [0, 0, 0, 0, 1, 1, 1, 1, 2]);
        let split = graph.connected_components(&[0, 0, 0, 1, 0, 0, 0, 0, 0]);
        assert_eq!(split.ids, [0, 0, 0, 1, 2, 2, 2, 2, 3]);
    }
}
