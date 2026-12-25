//! What the tray icon shows, built from the view (`apps/desktop/src/main/tray-menu.ts`): nothing
//! of Tauri here. `tray.rs` turns the model into a native menu, which Windows draws.

use quart_core::bridge::AppView;
use quart_core::format::format_duration;
use quart_core::i18n::{Locale, t};
use quart_core::ids::same_id;
use quart_core::time::{Ms, SECOND_MS, parse_iso};
use quart_core::timer_state::TimerState;

/// What an item does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Stop,
    Start,
    Open,
    SignIn,
    StopAndQuit,
    Quit,
}

impl TrayAction {
    const ALL: [Self; 6] = [Self::Stop, Self::Start, Self::Open, Self::SignIn, Self::StopAndQuit, Self::Quit];

    /// The item's id in the native menu.
    pub fn id(self) -> &'static str {
        match self {
            Self::Stop => "stop",
            Self::Start => "start",
            Self::Open => "open",
            Self::SignIn => "signIn",
            Self::StopAndQuit => "stopAndQuit",
            Self::Quit => "quit",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|a| a.id() == id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrayItem {
    Separator,
    /// Shown, not clickable.
    Label(String),
    Action {
        action: TrayAction,
        label: String,
        enabled: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayState {
    Tracking,
    Stopped,
    SignedOut,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayStatus {
    pub state: TrayState,
    pub tooltip: String,
}

/// Longer labels make the native menu wide; the window shows the full name. In UTF-16 units, as
/// Windows and the original count.
const MAX_LABEL: usize = 40;

fn shorten(label: &str) -> String {
    if label.encode_utf16().count() <= MAX_LABEL {
        return label.to_owned();
    }
    let mut room = MAX_LABEL - 1;
    let cut: String = label
        .chars()
        .take_while(|c| {
            let fits = c.len_utf16() <= room;
            room = room.saturating_sub(c.len_utf16());
            fits
        })
        .collect();
    format!("{}…", cut.trim_end())
}

fn elapsed_seconds(started_at: &str, now: Ms) -> i64 {
    parse_iso(started_at).map_or(0, |started| ((now - started) / SECOND_MS).max(0))
}

pub fn state_of(view: &AppView) -> TrayState {
    if !view.signed_in {
        return TrayState::SignedOut;
    }
    match view.timer {
        TimerState::Running(_) => TrayState::Tracking,
        TimerState::Stopped(_) => TrayState::Stopped,
    }
}

/// The project and task the tray's Start uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastProject {
    pub id: String,
    pub name: String,
    pub task_id: Option<String>,
}

/// The last project, while it still exists.
pub fn last_project(view: &AppView) -> Option<LastProject> {
    let last = view.last_selection.as_ref()?;
    let project = view.projects.iter().find(|p| same_id(&p.id, &last.project_id))?;
    let task = last.task_id.as_ref().and_then(|id| project.tasks.iter().find(|k| same_id(&k.id, id)));
    Some(LastProject { id: project.id.clone(), name: project.name.clone(), task_id: task.map(|k| k.id.clone()) })
}

pub fn tray_status(view: &AppView, locale: Locale, now: Ms) -> TrayStatus {
    let state = state_of(view);
    let tooltip = match state {
        TrayState::Tracking => {
            let elapsed = view.timer.running().map_or(0, |r| elapsed_seconds(&r.started_at, now));
            t(locale, "desktop.tray.tooltip.tracking", &[("duration", &format_duration(locale, elapsed))])
        }
        TrayState::Stopped => t(locale, "desktop.tray.tooltip.stopped", &[]),
        TrayState::SignedOut => t(locale, "desktop.tray.tooltip.signedOut", &[]),
    };
    TrayStatus { state, tooltip }
}

/// The menu for the three states (desktop-tray.png):
/// - tracking: "Tracking, 2h 14m" and the project (shown, not clickable), Stop tracking, Open
///   Quart, Stop tracking and quit;
/// - stopped: "Stopped, 3h 46m today", "Start: <last project>" (off without one, or while the
///   company can't track), Open Quart, Quit Quart;
/// - logged out: "Not logged in", Log in…, Quit Quart.
pub fn tray_menu(view: &AppView, locale: Locale, now: Ms) -> Vec<TrayItem> {
    let say = |key: &str| t(locale, key, &[]);
    let item = |action, label: String| TrayItem::Action { action, label, enabled: true };

    if !view.signed_in {
        return vec![
            TrayItem::Label(say("desktop.tray.signedOut")),
            TrayItem::Separator,
            item(TrayAction::SignIn, say("desktop.tray.signIn")),
            TrayItem::Separator,
            item(TrayAction::Quit, say("desktop.tray.quit")),
        ];
    }

    if let TimerState::Running(running) = &view.timer {
        let duration = format_duration(locale, elapsed_seconds(&running.started_at, now));
        let project = view.projects.iter().find(|p| same_id(&p.id, &running.project_id));
        let mut items = vec![TrayItem::Label(t(locale, "desktop.tray.tracking", &[("duration", &duration)]))];
        items.extend(project.map(|p| TrayItem::Label(shorten(&p.name))));
        items.extend([
            TrayItem::Separator,
            item(TrayAction::Stop, say("desktop.tray.stop")),
            item(TrayAction::Open, say("desktop.tray.open")),
            TrayItem::Separator,
            item(TrayAction::StopAndQuit, say("desktop.tray.stopAndQuit")),
        ]);
        return items;
    }

    let today = format_duration(locale, view.today.worked_seconds);
    let (label, enabled) = match last_project(view) {
        Some(last) => (shorten(&t(locale, "desktop.tray.start", &[("project", &last.name)])), !view.tracking_blocked()),
        None => (say("desktop.timer.start"), false),
    };
    vec![
        TrayItem::Label(t(locale, "desktop.tray.stopped", &[("duration", &today)])),
        TrayItem::Separator,
        TrayItem::Action { action: TrayAction::Start, label, enabled },
        item(TrayAction::Open, say("desktop.tray.open")),
        TrayItem::Separator,
        item(TrayAction::Quit, say("desktop.tray.quit")),
    ]
}

/// "&" marks an access key in a Windows menu; a project named "R&D" must show its "&".
pub fn native_label(label: &str) -> String {
    label.replace('&', "&&")
}

#[cfg(test)]
mod tests {
    use quart_core::api::CompanyStatus;
    use quart_core::bridge::{AppNotice, NoticeKind, Selection};

    use super::*;
    use crate::test_views::{P1, now, running_view, signed_out_view, view};

    /// Labels, `---` for a separator, and `(…)` around what can't be clicked.
    fn drawn(items: &[TrayItem]) -> Vec<String> {
        items
            .iter()
            .map(|i| match i {
                TrayItem::Separator => "---".to_owned(),
                TrayItem::Label(label) | TrayItem::Action { label, enabled: false, .. } => format!("({label})"),
                TrayItem::Action { label, .. } => label.clone(),
            })
            .collect()
    }

    fn actions(items: &[TrayItem]) -> Vec<TrayAction> {
        items.iter().filter_map(|i| if let TrayItem::Action { action, .. } = i { Some(*action) } else { None }).collect()
    }

    fn start_of(view: &AppView) -> (String, bool) {
        tray_menu(view, Locale::Fr, now())
            .into_iter()
            .find_map(|i| match i {
                TrayItem::Action { action: TrayAction::Start, label, enabled } => Some((label, enabled)),
                _ => None,
            })
            .expect("the stopped menu has a Start")
    }

    #[test]
    fn shows_stop_and_the_project_when_running_and_start_when_stopped() {
        let running = tray_menu(&running_view(), Locale::Fr, now());
        assert_eq!(
            drawn(&running),
            [
                "(Suivi en cours, 2 h 14)",
                "(Refonte portail Atlas)",
                "---",
                "Arrêter le suivi",
                "Ouvrir Quart",
                "---",
                "Arrêter le suivi et quitter",
            ]
        );
        assert_eq!(actions(&running), [TrayAction::Stop, TrayAction::Open, TrayAction::StopAndQuit]);

        let stopped = tray_menu(&view(), Locale::Fr, now());
        assert_eq!(
            drawn(&stopped),
            [
                "(À l'arrêt, 3 h 46 aujourd'hui)",
                "---",
                "Démarrer\u{a0}: Refonte portail Atlas",
                "Ouvrir Quart",
                "---",
                "Quitter Quart",
            ]
        );
        assert_eq!(actions(&stopped), [TrayAction::Start, TrayAction::Open, TrayAction::Quit]);
    }

    #[test]
    fn labels_are_translated() {
        assert_eq!(
            drawn(&tray_menu(&running_view(), Locale::En, now())),
            [
                "(Tracking, 2h 14m)",
                "(Refonte portail Atlas)",
                "---",
                "Stop tracking",
                "Open Quart",
                "---",
                "Stop tracking and quit",
            ]
        );
        assert_eq!(
            drawn(&tray_menu(&view(), Locale::En, now())),
            ["(Stopped, 3h 46m today)", "---", "Start: Refonte portail Atlas", "Open Quart", "---", "Quit Quart"]
        );
        let out = signed_out_view();
        assert_eq!(
            drawn(&tray_menu(&out, Locale::Fr, now())),
            ["(Non connecté)", "---", "Se connecter…", "---", "Quitter Quart"]
        );
        let english = tray_menu(&out, Locale::En, now());
        assert_eq!(drawn(&english), ["(Not logged in)", "---", "Log in…", "---", "Quit Quart"]);
        assert_eq!(actions(&english), [TrayAction::SignIn, TrayAction::Quit]);
    }

    #[test]
    fn stopped_with_no_last_project_disables_start() {
        let never = AppView { last_selection: None, ..view() };
        // The last project was archived since: it is no longer in the list.
        let gone = Selection { project_id: "99999999-9999-4999-8999-999999999999".into(), task_id: None };
        for v in [never, AppView { last_selection: Some(gone), ..view() }] {
            assert_eq!(start_of(&v), ("Démarrer".to_owned(), false));
        }
        assert!(start_of(&view()).1);
    }

    #[test]
    fn read_only_and_suspended_disable_start() {
        for status in [CompanyStatus::ReadOnly, CompanyStatus::Suspended] {
            let mut v = view();
            v.company.as_mut().unwrap().status = status;
            assert!(!start_of(&v).1);
        }
        for kind in [NoticeKind::CompanyReadOnly, NoticeKind::CompanySuspended] {
            let notice = AppNotice { id: "n".into(), kind, title: "n".into(), text: "n body".into(), action: None };
            assert!(!start_of(&AppView { notices: vec![notice], ..view() }).1);
        }
    }

    #[test]
    fn shortens_a_long_project_name_so_the_menu_stays_narrow() {
        let long = "Refonte complète du portail client Atlas Assurances et migration";
        let mut v = running_view();
        v.projects.truncate(1);
        assert_eq!(v.projects[0].id, P1);
        v.projects[0].name = long.into();
        let TrayItem::Label(label) = &tray_menu(&v, Locale::Fr, now())[1] else { panic!("the project is a label") };
        assert!(label.encode_utf16().count() <= 40);
        let cut = label.strip_suffix('…').unwrap();
        assert!(long.starts_with(cut) && cut == cut.trim_end());
        // Characters of two units are never cut in half, and forty units are left alone.
        assert_eq!(shorten(&"😀".repeat(21)), format!("{}…", "😀".repeat(19)));
        assert_eq!(shorten(&"😀".repeat(20)), "😀".repeat(20));
    }

    #[test]
    fn the_icon_state_and_the_tooltip_follow_the_timer() {
        let status = |state, tooltip: &str| TrayStatus { state, tooltip: tooltip.into() };
        assert_eq!(
            tray_status(&running_view(), Locale::Fr, now()),
            status(TrayState::Tracking, "Quart\u{a0}: suivi en cours, 2 h 14")
        );
        assert_eq!(tray_status(&running_view(), Locale::En, now()), status(TrayState::Tracking, "Quart: tracking, 2h 14m"));
        assert_eq!(tray_status(&view(), Locale::Fr, now()), status(TrayState::Stopped, "Quart\u{a0}: à l'arrêt"));
        assert_eq!(tray_status(&signed_out_view(), Locale::En, now()), status(TrayState::SignedOut, "Quart: not logged in"));
    }

    #[test]
    fn start_uses_the_last_project_and_its_task_while_they_exist() {
        let last = last_project(&view()).unwrap();
        assert_eq!((last.id.as_str(), last.task_id.is_some()), (P1, true));
        let mut v = view();
        v.projects[0].tasks.clear();
        assert_eq!(last_project(&v).unwrap().task_id, None);
    }

    #[test]
    fn every_action_is_found_again_by_its_id_in_the_native_menu() {
        for action in TrayAction::ALL {
            assert_eq!(TrayAction::from_id(action.id()), Some(action));
        }
        assert_eq!(TrayAction::from_id("sep-1"), None);
        assert_eq!(native_label("R&D"), "R&&D");
    }
}
