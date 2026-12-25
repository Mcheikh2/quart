//! The tray icon: always shows whether the timer runs (`apps/desktop/src/main/tray.ts`). The menu
//! and the words come from `tray_menu.rs`; this file only hands them to Windows. A left click
//! opens the window, a right click the menu. Everything here runs on the main thread.

use quart_core::bridge::AppView;
use quart_core::time::{Clock, SystemClock};
use quart_os::system::menu_is_open;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Wry};

use crate::tray_icons::Picture;
use crate::tray_menu::{TrayAction, TrayItem, TrayStatus, native_label, tray_menu, tray_status};

const TRAY_ID: &str = "quart";

/// What the person did with the icon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayEvent {
    Clicked,
    Chose(TrayAction),
}

pub struct QuartTray {
    icon: TrayIcon,
    dark_taskbar: bool,
    picture: Picture,
    tooltip: String,
    menu: Vec<TrayItem>,
}

/// What the view looks like in the tray right now.
struct Look {
    picture: Picture,
    tooltip: String,
    menu: Vec<TrayItem>,
}

fn look(app: &AppHandle, view: &AppView, dark_taskbar: bool) -> Look {
    let now = SystemClock.now();
    let TrayStatus { state, tooltip } = tray_status(view, view.locale, now);
    // The taskbar with the icons is the main screen's.
    let scale = app.primary_monitor().ok().flatten().map_or(1.0, |m| m.scale_factor());
    Look { picture: Picture::new(state, dark_taskbar, scale), tooltip, menu: tray_menu(view, view.locale, now) }
}

fn native_menu(app: &AppHandle, items: &[TrayItem]) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    for item in items {
        let native: Box<dyn IsMenuItem<Wry>> = match item {
            TrayItem::Separator => Box::new(PredefinedMenuItem::separator(app)?),
            TrayItem::Label(label) => Box::new(MenuItem::new(app, native_label(label), false, None::<&str>)?),
            TrayItem::Action { action, label, enabled } => {
                Box::new(MenuItem::with_id(app, action.id(), native_label(label), *enabled, None::<&str>)?)
            }
        };
        menu.append(native.as_ref())?;
    }
    Ok(menu)
}

impl QuartTray {
    pub fn new(
        app: &AppHandle,
        view: &AppView,
        dark_taskbar: bool,
        on_event: impl Fn(TrayEvent) + Clone + Send + Sync + 'static,
    ) -> tauri::Result<Self> {
        let Look { picture, tooltip, menu } = look(app, view, dark_taskbar);
        let on_menu = on_event.clone();
        let icon = TrayIconBuilder::with_id(TRAY_ID)
            .icon(picture.image())
            .tooltip(&tooltip)
            .menu(&native_menu(app, &menu)?)
            .show_menu_on_left_click(false)
            .on_menu_event(move |_, event| {
                if let Some(action) = TrayAction::from_id(event.id().as_ref()) {
                    on_menu(TrayEvent::Chose(action));
                }
            })
            .on_tray_icon_event(move |_, event| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                    on_event(TrayEvent::Clicked);
                }
            })
            .build(app)?;
        Ok(Self { icon, dark_taskbar, picture, tooltip, menu })
    }

    /// The taskbar switched between light and dark.
    pub fn set_taskbar_dark(&mut self, dark: bool, view: &AppView) {
        self.dark_taskbar = dark;
        self.refresh(view);
    }

    /// Changes only what is different, so that a menu the person has open stays as it is for as
    /// long as it can. What Windows refused is tried again the next time.
    pub fn refresh(&mut self, view: &AppView) {
        let app = self.icon.app_handle().clone();
        let new = look(&app, view, self.dark_taskbar);
        let mut done = Ok(());
        if new.picture != self.picture {
            done = self.icon.set_icon(Some(new.picture.image())).map(|()| self.picture = new.picture);
        }
        if new.tooltip != self.tooltip {
            done = done.and(self.icon.set_tooltip(Some(&new.tooltip)).map(|()| self.tooltip = new.tooltip));
        }
        // Not under the person's pointer: the next refresh does it.
        if new.menu != self.menu && !menu_is_open() {
            let changed = native_menu(&app, &new.menu).and_then(|menu| self.icon.set_menu(Some(menu)));
            done = done.and(changed.map(|()| self.menu = new.menu));
        }
        if let Err(e) = done {
            log::error!("The tray icon could not be updated: {e}");
        }
    }

    pub fn remove(self) {
        // Tauri keeps a handle on it too: without this the icon would stay.
        self.icon.app_handle().remove_tray_by_id(TRAY_ID);
    }
}
