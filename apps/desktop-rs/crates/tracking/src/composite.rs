//! How the displays make one picture.

use quart_core::ports::{CompositeLayout, DisplayInfo};

/// The displays as they lie on the desk, scaled by one factor so the picture is at most
/// `max_width` wide (never enlarged).
#[expect(unused_variables, reason = "not written yet")]
pub fn layout_composite(displays: &[DisplayInfo], max_width: u32) -> CompositeLayout {
    todo!()
}
