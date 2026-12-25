//! The tray's pictures, built into the app: the full mark while tracking, the dial alone
//! otherwise, for a light and a dark taskbar, at the four sizes Windows shows them in.

use tauri::image::Image;
use tauri::include_image;

use crate::tray_menu::TrayState;

/// The scales there is a picture for (16, 20, 24 and 32 pixels).
const SCALES: [f64; 4] = [1.0, 1.25, 1.5, 2.0];

/// Which picture to show; the tray is redrawn when it changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Picture {
    tracking: bool,
    dark_taskbar: bool,
    size: usize,
}

impl Picture {
    /// Never smaller than the taskbar's own size, as long as there is one: Windows would blur it.
    pub fn new(state: TrayState, dark_taskbar: bool, scale: f64) -> Self {
        let size = SCALES.iter().position(|s| *s >= scale - 0.01).unwrap_or(SCALES.len() - 1);
        Self { tracking: state == TrayState::Tracking, dark_taskbar, size }
    }

    pub fn image(self) -> Image<'static> {
        const ON_LIGHT: [Image<'_>; 4] = [
            include_image!("icons/tray/win-on-light.png"),
            include_image!("icons/tray/win-on-light@1.25x.png"),
            include_image!("icons/tray/win-on-light@1.5x.png"),
            include_image!("icons/tray/win-on-light@2x.png"),
        ];
        const ON_DARK: [Image<'_>; 4] = [
            include_image!("icons/tray/win-on-dark.png"),
            include_image!("icons/tray/win-on-dark@1.25x.png"),
            include_image!("icons/tray/win-on-dark@1.5x.png"),
            include_image!("icons/tray/win-on-dark@2x.png"),
        ];
        const OFF_LIGHT: [Image<'_>; 4] = [
            include_image!("icons/tray/win-off-light.png"),
            include_image!("icons/tray/win-off-light@1.25x.png"),
            include_image!("icons/tray/win-off-light@1.5x.png"),
            include_image!("icons/tray/win-off-light@2x.png"),
        ];
        const OFF_DARK: [Image<'_>; 4] = [
            include_image!("icons/tray/win-off-dark.png"),
            include_image!("icons/tray/win-off-dark@1.25x.png"),
            include_image!("icons/tray/win-off-dark@1.5x.png"),
            include_image!("icons/tray/win-off-dark@2x.png"),
        ];
        let sizes = match (self.tracking, self.dark_taskbar) {
            (true, false) => ON_LIGHT,
            (true, true) => ON_DARK,
            (false, false) => OFF_LIGHT,
            (false, true) => OFF_DARK,
        };
        let [small, medium, large, double] = sizes;
        match self.size {
            0 => small,
            1 => medium,
            2 => large,
            _ => double,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_full_mark_while_tracking_the_dial_alone_otherwise_per_taskbar_theme() {
        let picture = |state, dark| Picture::new(state, dark, 1.0).image().rgba().to_vec();
        let (on_light, on_dark) = (picture(TrayState::Tracking, false), picture(TrayState::Tracking, true));
        let (off_light, off_dark) = (picture(TrayState::Stopped, false), picture(TrayState::Stopped, true));
        assert_eq!(picture(TrayState::SignedOut, false), off_light);
        assert_eq!(picture(TrayState::SignedOut, true), off_dark);
        let all = [on_light, on_dark, off_light, off_dark];
        for (i, a) in all.iter().enumerate() {
            assert!(a.chunks(4).any(|p| p[3] != 0), "an empty picture is an invisible icon");
            assert!(all.iter().skip(i + 1).all(|b| a != b));
        }
    }

    #[test]
    fn the_picture_fits_the_screens_scale() {
        for (scale, pixels) in [(1.0, 16), (1.25, 20), (1.5, 24), (1.75, 32), (2.0, 32), (3.0, 32), (0.0, 16)] {
            for state in [TrayState::Tracking, TrayState::Stopped] {
                for dark in [false, true] {
                    let image = Picture::new(state, dark, scale).image();
                    assert_eq!((image.width(), image.height()), (pixels, pixels), "{scale}");
                    assert_eq!(image.rgba().len() as u32, pixels * pixels * 4);
                }
            }
        }
    }
}
