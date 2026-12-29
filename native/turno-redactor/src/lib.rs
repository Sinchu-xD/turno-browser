#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

use alloc::{vec, vec::Vec};

// Zero denotes the root and the end of each list. Needle indices are stored plus one.
#[derive(Default, Clone)]
struct Node {
    unit: u16,
    sibling: u32,
    child: u32,
    fail: u32,
    output: u32,
    needle: u32,
}

/// Aho-Corasick over JS code units. The root has a direct table, other nodes share
/// their edge storage with the trie. No normalization, including for lone surrogates.
pub struct Matcher {
    root: Vec<u32>,
    nodes: Vec<Node>,
    count: usize,
}

impl Matcher {
    pub fn new(needles: &[&[u16]]) -> Self {
        let mut m = Self {
            root: vec![0; 65536],
            nodes: vec![Node::default()],
            count: needles.len(),
        };
        let mut queue = Vec::new();
        for (id, needle) in needles.iter().enumerate() {
            let mut at = 0;
            for &unit in *needle {
                let mut to = m.child(at, unit);
                if to == 0 {
                    to = m.nodes.len() as u32;
                    let sibling = m.nodes[at as usize].child;
                    m.nodes.push(Node {
                        unit,
                        sibling,
                        ..Node::default()
                    });
                    if at == 0 {
                        m.root[unit as usize] = to;
                        queue.push(to);
                    } else {
                        m.nodes[at as usize].child = to;
                    }
                }
                at = to;
            }
            if at != 0 && m.nodes[at as usize].needle == 0 {
                m.nodes[at as usize].needle = id as u32 + 1;
            }
        }
        // Breadth first: every failure link leads to a completed shallower node.
        let mut i = 0;
        while i < queue.len() {
            let at = queue[i];
            i += 1;
            let node = &m.nodes[at as usize];
            let fail = node.fail;
            let mut child = node.child;
            m.nodes[at as usize].output = if node.needle > 0 {
                at
            } else {
                m.nodes[fail as usize].output
            };
            while child != 0 {
                let index = child as usize;
                m.nodes[index].fail = m.step(fail, m.nodes[index].unit);
                queue.push(child);
                child = m.nodes[index].sibling;
            }
        }
        m
    }

    fn child(&self, at: u32, unit: u16) -> u32 {
        if at == 0 {
            return self.root[unit as usize];
        }
        let mut child = self.nodes[at as usize].child;
        while child != 0 && self.nodes[child as usize].unit != unit {
            child = self.nodes[child as usize].sibling;
        }
        child
    }

    fn step(&self, mut at: u32, unit: u16) -> u32 {
        loop {
            let to = self.child(at, unit);
            if to != 0 || at == 0 {
                return to;
            }
            at = self.nodes[at as usize].fail;
        }
    }

    /// Distinct matching indices in the same discovery order as MultiMatch.find.
    pub fn find(&self, text: &[u16]) -> Vec<u32> {
        let mut found = Vec::new();
        let mut seen = vec![false; self.count];
        let mut at = 0;
        for &unit in text {
            at = self.step(at, unit);
            let mut out = self.nodes[at as usize].output;
            while out != 0 {
                let node = &self.nodes[out as usize];
                let id = node.needle - 1;
                if seen[id as usize] {
                    break;
                }
                seen[id as usize] = true;
                found.push(id);
                out = self.nodes[node.fail as usize].output;
            }
        }
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    #[test]
    fn overlaps_duplicates_and_unpaired_units() {
        let m = Matcher::new(&[&[1, 2, 3][..], &[2, 3], &[3], &[2, 3], &[], &[0xd800, 0]]);
        assert_eq!(m.find(&[1, 2, 3, 2, 3, 0xd800, 0]), vec![0, 1, 2, 5]);
        assert!(m.find(&[]).is_empty());
        assert_eq!(m.find(&[0xd800, 0, 3]), vec![5, 2]);
    }
}
