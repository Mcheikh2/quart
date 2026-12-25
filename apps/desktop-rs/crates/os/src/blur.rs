//! The blur a company can ask for.
//!
//! Three box blurs in a row are a Gaussian blur to the eye, at a cost that doesn't depend on its
//! strength. These widths (23, 25 and 25 pixels) have the variance of a sigma of 12.

/// Blurs a picture of 4 bytes per pixel, `width` pixels wide. The edges are as if they went on.
pub(crate) fn blur(mut picture: Vec<u8>, width: usize) -> Vec<u8> {
    let mut spare = vec![0; picture.len()];
    pass::<11>(&mut picture, &mut spare, width);
    pass::<12>(&mut picture, &mut spare, width);
    pass::<12>(&mut picture, &mut spare, width);
    picture
}

fn pass<const RADIUS: usize>(picture: &mut [u8], spare: &mut [u8], width: usize) {
    let row = width * 4;
    for (from, to) in picture.chunks_exact(row).zip(spare.chunks_exact_mut(row)) {
        along_a_row::<RADIUS>(from, to);
    }
    down_the_columns::<RADIUS>(spare, picture, row);
}

/// The mean of a box, from its sum. A sum is at most 25 × 255, so 16 bits are enough.
fn mean<const RADIUS: usize>(sum: u16) -> u8 {
    let size = (2 * RADIUS + 1) as u16;
    ((sum + size / 2) / size) as u8
}

fn along_a_row<const RADIUS: usize>(from: &[u8], to: &mut [u8]) {
    let from = from.as_chunks::<4>().0;
    let last = from.len() - 1;
    let mut sum = [0_u16; 4];
    let add = |sum: &mut [u16; 4], x: usize| (0..4).for_each(|c| sum[c] += u16::from(from[x.min(last)][c]));
    let take = |sum: &mut [u16; 4], x: usize| (0..4).for_each(|c| sum[c] -= u16::from(from[x][c]));
    // The box around the first pixel: itself, `RADIUS` copies of it on the left, those on the right.
    (0..=RADIUS).for_each(|_| add(&mut sum, 0));
    (1..=RADIUS).for_each(|x| add(&mut sum, x));
    for (x, pixel) in to.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        *pixel = sum.map(mean::<RADIUS>);
        add(&mut sum, x + RADIUS + 1);
        take(&mut sum, x.saturating_sub(RADIUS));
    }
}

/// The same for all columns at once, row after row, as the memory lies.
fn down_the_columns<const RADIUS: usize>(from: &[u8], to: &mut [u8], row: usize) {
    let last = from.len() / row - 1;
    let row_at = |y: usize| &from[y * row..(y + 1) * row];
    let mut sums = vec![0_u16; row];
    let add = |sums: &mut [u16], y: usize| sums.iter_mut().zip(row_at(y.min(last))).for_each(|(s, v)| *s += u16::from(*v));
    let take = |sums: &mut [u16], y: usize| sums.iter_mut().zip(row_at(y)).for_each(|(s, v)| *s -= u16::from(*v));
    (0..=RADIUS).for_each(|_| add(&mut sums, 0));
    (1..=RADIUS).for_each(|y| add(&mut sums, y));
    for (y, line) in to.chunks_exact_mut(row).enumerate() {
        line.iter_mut().zip(&sums).for_each(|(v, s)| *v = mean::<RADIUS>(*s));
        add(&mut sums, y + RADIUS + 1);
        take(&mut sums, y.saturating_sub(RADIUS));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grey(width: usize, height: usize, at: impl Fn(usize, usize) -> u8) -> Vec<u8> {
        (0..height).flat_map(|y| (0..width).map(move |x| (x, y))).flat_map(|(x, y)| [at(x, y); 4]).collect()
    }

    #[test]
    fn a_flat_picture_stays_as_it_is() {
        for value in [0, 1, 127, 254, 255] {
            // Smaller than the box, a single row, a single column, and larger.
            for (width, height) in [(1, 1), (1, 40), (40, 1), (5, 3), (60, 50)] {
                let flat = grey(width, height, |_, _| value);
                assert_eq!(blur(flat.clone(), width), flat, "{value} in {width}x{height}");
            }
        }
    }

    #[test]
    fn a_point_spreads_as_a_gaussian_of_sigma_12() {
        // A bright line, wide enough for the 8 bits to keep its shape once spread.
        let (width, centre) = (201, 100_usize);
        for turned in [false, true] {
            let (w, h) = if turned { (1, width) } else { (width, 1) };
            let line = grey(w, h, |x, y| if (x + y).abs_diff(centre) <= 7 { 255 } else { 0 });
            let blurred: Vec<f64> = blur(line, w).as_chunks::<4>().0.iter().map(|p| f64::from(p[0])).collect();
            let total: f64 = blurred.iter().sum();
            let variance = blurred.iter().enumerate().map(|(x, v)| v * (x as f64 - centre as f64).powi(2)).sum::<f64>() / total;
            // Less what the line itself has: (15² - 1) / 12.
            let sigma = (variance - 224.0 / 12.0).sqrt();
            assert!((sigma - 12.0).abs() < 0.5, "{sigma}");
            assert!((total / (15.0 * 255.0) - 1.0).abs() < 0.05, "the light is kept: {total}");
        }
    }

    #[test]
    fn colours_do_not_mix() {
        let red: Vec<u8> = (0..60 * 60).flat_map(|i| if i % 60 < 30 { [255, 0, 0, 255] } else { [0, 0, 0, 255] }).collect();
        for pixel in blur(red, 60).as_chunks::<4>().0 {
            assert_eq!(pixel[1..], [0, 0, 255]);
        }
    }
}
