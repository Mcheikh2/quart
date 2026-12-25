//! How the displays make one picture.

use quart_core::ports::{Bounds, CompositeLayout, DisplayInfo, Tile};

/// The displays as they lie on the desk (moved so the leftmost and the topmost are at 0), scaled by
/// one factor so the picture is at most `max_width` wide (never enlarged). The edges are rounded,
/// so displays that touch still touch. Gaps between displays are left to the black canvas, and
/// displays without a size are left out.
pub fn layout_composite(displays: &[DisplayInfo], max_width: u32) -> CompositeLayout {
    let shown: Vec<_> = displays.iter().filter(|d| d.bounds.width > 0 && d.bounds.height > 0).collect();
    let least = |of: fn(&Bounds) -> i32| shown.iter().map(|d| of(&d.bounds)).min().map(f64::from);
    let (Some(min_x), Some(min_y)) = (least(|b| b.x), least(|b| b.y)) else {
        return CompositeLayout { scale: 1.0, ..CompositeLayout::default() };
    };
    let right = |b: &Bounds| f64::from(b.x) - min_x + f64::from(b.width);
    let bottom = |b: &Bounds| f64::from(b.y) - min_y + f64::from(b.height);
    let total_width = shown.iter().map(|d| right(&d.bounds)).fold(0.0, f64::max);
    let scale = (f64::from(max_width) / total_width).min(1.0);
    let scaled = |edge: f64| js_round(edge * scale) as u32;

    let tiles: Vec<Tile> = shown
        .iter()
        .map(|d| {
            let left = scaled(f64::from(d.bounds.x) - min_x);
            let top = scaled(f64::from(d.bounds.y) - min_y);
            Tile {
                id: d.id.clone(),
                left,
                top,
                width: (scaled(right(&d.bounds)) - left).max(1),
                height: (scaled(bottom(&d.bounds)) - top).max(1),
            }
        })
        .collect();
    CompositeLayout {
        width: tiles.iter().map(|t| t.left + t.width).max().unwrap_or(0),
        height: tiles.iter().map(|t| t.top + t.height).max().unwrap_or(0),
        scale,
        tiles,
    }
}

/// JavaScript's `Math.round`: a half goes up, below zero too (`f64::round` goes away from zero).
fn js_round(x: f64) -> f64 {
    let whole = x.floor();
    if x - whole >= 0.5 { whole + 1.0 } else { whole }
}

#[cfg(test)]
mod tests {
    use super::js_round;

    #[test]
    fn halves_go_up_as_in_javascript() {
        let rounded = [0.4, 0.5, 1.5, 2.5, -0.5, -1.5, -1.6, 0.499_999_999_999_999_94].map(js_round);
        assert_eq!(rounded, [0.0, 1.0, 2.0, 3.0, 0.0, -1.0, -2.0, 0.0]);
    }
}
