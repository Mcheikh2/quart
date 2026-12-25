//! The layout of a screenshot (`apps/desktop/test/composite.test.ts`).

use quart_core::ports::{Bounds, CompositeLayout, DisplayInfo, Tile};
use quart_tracking::layout_composite;

fn display(id: &str, x: i32, y: i32, width: i32, height: i32) -> DisplayInfo {
    DisplayInfo { id: id.into(), bounds: Bounds { x, y, width, height } }
}

fn tile(id: &str, left: u32, top: u32, width: u32, height: u32) -> Tile {
    Tile { id: id.into(), left, top, width, height }
}

#[test]
fn displays_are_laid_out_as_on_the_desk_and_scaled_to_the_width() {
    let displays = [display("a", -1920, 0, 1920, 1080), display("b", 0, 100, 1920, 1080)];
    let expected = CompositeLayout {
        width: 1920,
        height: 590,
        scale: 0.5,
        tiles: vec![tile("a", 0, 0, 960, 540), tile("b", 960, 50, 960, 540)],
    };
    assert_eq!(layout_composite(&displays, 1920), expected);
}

#[test]
fn a_small_layout_is_not_enlarged() {
    let layout = layout_composite(&[display("a", 10, 10, 800, 600)], 1920);
    assert_eq!((layout.scale, &layout.tiles[0]), (1.0, &tile("a", 0, 0, 800, 600)));
}

#[test]
fn displays_without_a_size_are_left_out() {
    let empty = CompositeLayout { width: 0, height: 0, scale: 1.0, tiles: Vec::new() };
    assert_eq!(layout_composite(&[], 1920), empty);
    let flat = display("x", 0, 0, 0, 10);
    assert_eq!(layout_composite(std::slice::from_ref(&flat), 1920), empty);
    assert_eq!(layout_composite(&[flat, display("a", 0, 0, 800, 600)], 1920).tiles, [tile("a", 0, 0, 800, 600)]);
}

#[test]
fn displays_that_touch_still_touch_once_rounded() {
    let displays = [display("a", 0, 0, 1366, 768), display("b", 1366, 0, 1280, 1024), display("c", 2646, 0, 1, 1)];
    let layout = layout_composite(&displays, 1000);
    let edges: Vec<_> = layout.tiles.iter().map(|t| (t.left, t.left + t.width)).collect();
    // The last one would round to nothing: it keeps a pixel.
    assert_eq!(edges, [(0, 516), (516, 1000), (1000, 1001)]);
}
