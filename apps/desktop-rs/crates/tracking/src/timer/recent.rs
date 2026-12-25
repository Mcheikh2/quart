//! The last few things remembered about entries.

use std::collections::VecDeque;

use quart_core::ids::same_id;

const MAX_REMEMBERED: usize = 20;

/// One value per entry id. The entry first noted longest ago is forgotten when there are too many.
pub struct Recent<T>(VecDeque<(String, T)>);

impl<T> Default for Recent<T> {
    fn default() -> Self {
        Self(VecDeque::new())
    }
}

impl<T: Clone> Recent<T> {
    pub fn note(&mut self, entry_id: String, value: T) {
        if let Some((_, known)) = self.0.iter_mut().find(|(id, _)| same_id(id, &entry_id)) {
            *known = value;
            return;
        }
        self.0.push_back((entry_id, value));
        if self.0.len() > MAX_REMEMBERED {
            self.0.pop_front();
        }
    }

    pub fn get(&self, entry_id: &str) -> Option<T> {
        self.0.iter().find(|(id, _)| same_id(id, entry_id)).map(|(_, value)| value.clone())
    }

    pub fn forget(&mut self, entry_id: &str) {
        self.0.retain(|(id, _)| !same_id(id, entry_id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_twenty_latest_entries_are_remembered_whatever_the_case() {
        let mut recent = Recent::default();
        for n in 0..20 {
            recent.note(format!("e{n}"), n);
        }
        recent.note("E0".into(), 100); // known: it keeps its place
        assert_eq!(recent.get("e0"), Some(100));
        recent.note("e20".into(), 20);
        assert_eq!((recent.get("e0"), recent.get("e1"), recent.get("E20")), (None, Some(1), Some(20)));
        recent.forget("E1");
        assert_eq!(recent.get("e1"), None);
    }
}
