//! What the entry changes still waiting in the outbox say about the timer.

use std::collections::HashSet;

use quart_core::api::EntryUpsert;
use quart_core::ids::{id_key, same_id};
use quart_core::outbox::{OpPayload, OutboxOp};
use quart_core::timer_state::{Running, StopRef, Stopped, TimerState};

/// A queued entry change: the entry's id, and what it becomes.
type Change<'a> = (&'a str, &'a EntryUpsert);

fn entry_changes(ops: &[OutboxOp]) -> Vec<Change<'_>> {
    let change = |op| match op {
        &OutboxOp { payload: OpPayload::Entry { ref entry_id, ref body }, .. } => Some((entry_id.as_str(), body)),
        _ => None,
    };
    ops.iter().filter_map(change).collect()
}

/// The entries with a change still waiting, as [`id_key`]s.
pub fn queued_ids(ops: &[OutboxOp]) -> HashSet<String> {
    entry_changes(ops).into_iter().map(|(id, _)| id_key(id)).collect()
}

/// The state the queue implies, when it differs from the `saved` one (a crash can fall between the
/// two writes). The last change of each entry counts: a queued start with no later change of its
/// entry is running (it may sit before a re-issued stop of a tail); otherwise the saved running
/// entry's own last change decides.
pub fn implied_state(ops: &[OutboxOp], saved: &TimerState) -> Option<TimerState> {
    let changes = entry_changes(ops);
    let mut seen = HashSet::new();
    // From the newest: the first change met of each entry is its last one.
    let open = changes.iter().rev().find(|(id, body)| seen.insert(id_key(id)) && body.ended_at.is_none());
    if let Some(&(id, body)) = open {
        let known = saved.running().is_some_and(|r| same_id(&r.entry_id, id));
        return (!known).then(|| started_by(id, body));
    }
    let last_of = |entry_id: &str| changes.iter().rev().find(|(id, _)| same_id(id, entry_id));
    match saved {
        TimerState::Running(r) => last_of(&r.entry_id).and_then(stopped_by),
        TimerState::Stopped(Stopped { pending_stop: Some(stop), .. }) if last_of(&stop.entry_id).is_some() => None,
        TimerState::Stopped(_) => changes.last().and_then(stopped_by),
    }
}

fn started_by(entry_id: &str, body: &EntryUpsert) -> TimerState {
    TimerState::Running(Running {
        entry_id: entry_id.to_owned(),
        project_id: body.project_id.clone(),
        task_id: body.task_id.clone(),
        started_at: body.started_at.clone(),
    })
}

fn stopped_by(&(entry_id, body): &Change<'_>) -> Option<TimerState> {
    let stop = StopRef {
        entry_id: entry_id.to_owned(),
        at: body.ended_at.clone()?,
        project_id: body.project_id.clone(),
        task_id: body.task_id.clone(),
        reissued: false,
    };
    Some(TimerState::Stopped(Stopped { pending_stop: Some(stop), ..Stopped::default() }))
}
