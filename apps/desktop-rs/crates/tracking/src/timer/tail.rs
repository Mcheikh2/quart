//! Telling this device's own entry, changed by a screenshot deletion, from another machine's timer.

use quart_core::api::{BLOCK_MS, EntryDto, EntrySource, is_split_tail, same_task};
use quart_core::ids::same_id;
use quart_core::time::parse_iso;

/// The running server entry `x` is this device's own continuation of the entry `entry_id`, not
/// another machine's timer: the same id (a trim: a screenshot deletion moved its start), or the
/// split tail of that entry as the server stores it now (`stale`; see [`is_split_tail`]). Without
/// `stale` only a trim can match.
///
/// `stopped_at` is the person's stop of that entry, for a stop. When `stale` ends at that very
/// instant, the server took this device's stop and the entry was closed then, not cut while it ran:
/// nothing running now is its tail (even a stop that fell exactly on a boundary).
pub fn is_own_tail(x: &EntryDto, entry_id: &str, stopped_at: Option<&str>, stale: Option<&EntryDto>) -> bool {
    if x.source != EntrySource::Desktop || x.ended_at.is_some() {
        return false;
    }
    if same_id(&x.id, entry_id) {
        return true;
    }
    let Some(stale) = stale.filter(|s| same_id(&s.id, entry_id)) else {
        return false;
    };
    let stop = stopped_at.and_then(parse_iso);
    let closed_by_the_stop = stop.is_some() && stop == stale.ended_at.as_deref().and_then(parse_iso);
    !closed_by_the_stop && is_split_tail(x, stale)
}

/// `x` could be the split tail of this entry, so the entry as stored is worth fetching: a desktop
/// timer started on a 10-minute boundary, with its project and task.
pub fn may_be_tail(x: &EntryDto, entry_id: &str, project_id: &str, task_id: Option<&str>) -> bool {
    x.source == EntrySource::Desktop
        && x.ended_at.is_none()
        && !same_id(&x.id, entry_id)
        && parse_iso(&x.started_at).is_some_and(|at| at % BLOCK_MS == 0)
        && same_id(&x.project_id, project_id)
        && same_task(x.task_id.as_deref(), task_id)
}
