//! What this device is tracking right now, as stored in `timer.json` and shown in the window.

use serde::{Deserialize, Serialize};

/// The person's stop of an entry: which entry, at which instant, and its project and task (used
/// to recognise the server's tail of that entry).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopRef {
    pub entry_id: String,
    pub at: String,
    pub project_id: String,
    pub task_id: Option<String>,
    /// This stop was re-issued by the timer, not pressed by the person: the loop guard remembers it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reissued: bool,
}

/// The person tracks somewhere else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OtherDevice {
    /// This device's timer was running and stopped because of it.
    StoppedHere,
    /// Nothing was running here: a first sign-in, or the person had stopped this one.
    Elsewhere,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stopped {
    /// Cleared by the next state change, or when the server is seen running nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other_device: Option<OtherDevice>,
    /// The person's last stop, kept (also across restarts) until something new starts, or the
    /// server is seen running nothing with the stop sent. If the stop is dropped and the server's
    /// tail of the entry runs on, the re-issued stop uses this instant, so paid time is never
    /// extended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_stop: Option<StopRef>,
    /// The server keeps refusing the same re-issued stop and the timer stopped retrying: the
    /// person is told that the stop could not be saved.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stop_rejected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Running {
    pub entry_id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub started_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum TimerState {
    Stopped(Stopped),
    Running(Running),
}

impl Default for TimerState {
    fn default() -> Self {
        Self::Stopped(Stopped::default())
    }
}

impl TimerState {
    pub fn running(&self) -> Option<&Running> {
        match self {
            Self::Running(r) => Some(r),
            Self::Stopped(_) => None,
        }
    }

    pub fn is_running(&self) -> bool {
        self.running().is_some()
    }

    pub fn stopped(&self) -> Option<&Stopped> {
        match self {
            Self::Stopped(s) => Some(s),
            Self::Running(_) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_json_is_the_one_the_window_and_the_typescript_app_use() {
        let plain = TimerState::default();
        assert_eq!(serde_json::to_value(&plain).unwrap(), json!({ "status": "stopped" }));
        let running = TimerState::Running(Running {
            entry_id: "e".into(),
            project_id: "p".into(),
            task_id: None,
            started_at: "2026-11-08T09:00:00.000Z".into(),
        });
        let text = json!({ "status": "running", "entryId": "e", "projectId": "p", "taskId": null, "startedAt": "2026-11-08T09:00:00.000Z" });
        assert_eq!(serde_json::to_value(&running).unwrap(), text);
        assert_eq!(serde_json::from_value::<TimerState>(text).unwrap(), running);
        let stopped: TimerState = serde_json::from_value(json!({
            "status": "stopped", "otherDevice": "stopped_here", "stopRejected": true,
            "pendingStop": { "entryId": "e", "at": "2026-11-08T09:30:00.000Z", "projectId": "p", "taskId": "t" },
        }))
        .unwrap();
        let s = stopped.stopped().unwrap();
        assert_eq!(s.other_device, Some(OtherDevice::StoppedHere));
        assert!(s.stop_rejected && !s.pending_stop.as_ref().unwrap().reissued);
    }
}
