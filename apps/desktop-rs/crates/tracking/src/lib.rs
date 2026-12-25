//! What the app counts while the timer runs. Nothing here reads the keyboard, the screen or the
//! network: the tracker feeds it.
//!
//! - [`activity`]: seconds with input, idle and per app, in 10-minute blocks (`src/main/tracking/activity.ts`);
//! - [`idle`]: when nobody has touched the computer for a while (`src/main/tracking/idle.ts`);
//! - [`shots`]: the random moments of screenshots (`src/main/capture/schedule.ts`);
//! - [`composite`]: how several displays make one picture (`src/main/capture/composite.ts`);
//! - [`timer`] and [`timer_store`]: what this device is tracking (`src/main/tracking/timer.ts`).

pub mod activity;
pub mod composite;
pub mod idle;
pub mod shots;
pub mod timer;
pub mod timer_store;

pub use activity::ActivityAccumulator;
pub use composite::layout_composite;
pub use idle::IdleDetector;
pub use shots::plan_shots;
pub use timer::{TimerDeps, TimerError, TimerService, is_own_tail};
pub use timer_store::{FileTimerStore, TimerStore};
