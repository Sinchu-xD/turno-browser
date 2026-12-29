//! Images a puzzle hands the page: the raster it draws its background and its piece on, and the
//! answer a GeeTest slider asks for (how far, in CSS px, the piece has to move).
//!
//! The images arrive as the bytes the widget already downloaded (a PNG or a JPEG body), so the
//! core decodes them itself: a grayscale plane per image, the piece's top edge compared down the
//! background for each candidate x by normalized cross-correlation, and the x with the best score.
//! The scan is the one Captain reads from its contour step, reduced to what a core with no model
//! can do well: a single pass over the piece's rows, normalized per column, and a second opinion
//! only when the best score is close to a runner-up.
//!
//! The twin is `packages/browser/src/captcha-core/image.ts`: it holds the arithmetic of the
//! device-independent answer (each candidate's score as an f64) and calls the addon for the
//! decode and the per-candidate scores, so the oracle compares the answer both compute.

/// A decoded image: a grayscale plane, `width` by `height` pixels, one byte per pixel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Gray {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

/// The image's format from its first bytes, or `None` when it is none of the three.
pub fn format(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8]) {
        Some("jpeg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("webp")
    } else {
        None
    }
}

/// The largest image the core decodes: a puzzle's piece and background are a few hundred
/// kilobytes, and a body over this is refused before it is expanded (a claimed size is a way to
/// ask a process for memory it does not have).
pub const MAX_PIXELS: u64 = 20_000_000;

/// A PNG, a JPEG or a WebP body, decoded to [`Gray`] with the luma of its pixels, or why not.
pub fn decode(bytes: &[u8]) -> Result<Gray, String> {
    let kind = format(bytes).ok_or_else(|| "not a PNG, a JPEG or a WebP image".to_string())?;
    let format = match kind {
        "png" => image::ImageFormat::Png,
        "jpeg" => image::ImageFormat::Jpeg,
        _ => image::ImageFormat::WebP,
    };
    let decoded = image::ImageReader::with_format(std::io::Cursor::new(bytes), format)
        .decode()
        .map_err(|e| format!("{kind}: {e}"))?;
    let (width, height) = (decoded.width(), decoded.height());
    if width == 0 || height == 0 {
        return Err(format!("{kind}: no pixels"));
    }
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(format!(
            "{kind}: {width} by {height} pixels, over the {MAX_PIXELS} the core decodes"
        ));
    }
    let luma = decoded.to_luma8();
    Ok(Gray {
        width,
        height,
        pixels: luma.into_raw(),
    })
}

/// A point on a plane.
pub type Pair = [f64; 2];

/// The score of the piece at candidate `x`: the mean normalized correlation of the piece's pixels
/// with the background's, over the piece's rows at `piece_top`. `bg` and `piece` are the planes,
/// and `x` is in the background's pixels. `NaN` when the window does not fit.
pub fn score_at(bg: &Gray, piece: &Gray, piece_top: u32, x: u32) -> f64 {
    if piece.width == 0
        || piece.height == 0
        || x + piece.width > bg.width
        || piece_top + piece.height > bg.height
    {
        return f64::NAN;
    }
    let mut sum_p = 0.0f64;
    let mut sum_p2 = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut sum_b2 = 0.0f64;
    let mut sum_pb = 0.0f64;
    let n = f64::from(piece.width) * f64::from(piece.height);
    for row in 0..piece.height {
        let p_row = row * piece.width;
        let b_row = (piece_top + row) * bg.width + x;
        for col in 0..piece.width {
            let p = f64::from(piece.pixels[(p_row + col) as usize]);
            let b = f64::from(bg.pixels[(b_row + col) as usize]);
            sum_p += p;
            sum_p2 += p * p;
            sum_b += b;
            sum_b2 += b * b;
            sum_pb += p * b;
        }
    }
    let cov = sum_pb - sum_p * sum_b / n;
    let var_p = sum_p2 - sum_p * sum_p / n;
    let var_b = sum_b2 - sum_b * sum_b / n;
    if var_p <= 0.0 || var_b <= 0.0 {
        return 0.0;
    }
    cov / libm::sqrt(var_p * var_b)
}

/// The x (in the background's pixels) the piece has to move to, and its best score: the highest
/// [`score_at`] over the range a slider can reach, `left` to `right` inclusive. `None` when no
/// candidate fits or every score is `NaN`.
pub fn best_x(
    bg: &Gray,
    piece: &Gray,
    piece_top: u32,
    left: u32,
    right: u32,
) -> Option<(u32, f64)> {
    let mut best: Option<(u32, f64)> = None;
    for x in left..=right {
        let score = score_at(bg, piece, piece_top, x);
        if score.is_nan() {
            continue;
        }
        if best.is_none_or(|(_, top)| score > top) {
            best = Some((x, score));
        }
    }
    best
}

/// The CSS px a drag has to cover: the best x minus where the piece starts, scaled by the ratio
/// of CSS px to background pixels the page reports. A negative answer (the piece starts past the
/// answer) is not a drag: `None`.
pub fn slide_answer(best_x_px: u32, start_x_px: u32, css_per_px: f64) -> Option<f64> {
    if best_x_px <= start_x_px || !css_per_px.is_finite() || css_per_px <= 0.0 {
        return None;
    }
    Some(f64::from(best_x_px - start_x_px) * css_per_px)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plane(width: u32, height: u32, f: impl Fn(u32, u32) -> u8) -> Gray {
        let mut pixels = Vec::with_capacity((width * height) as usize);
        for y in 0..height {
            for x in 0..width {
                pixels.push(f(x, y));
            }
        }
        Gray {
            width,
            height,
            pixels,
        }
    }

    #[test]
    fn the_piece_is_found_where_the_background_holds_it() {
        // A background whose left half is a gradient and whose right half repeats a small pattern;
        // the piece is the pattern cut out of the right half.
        let bg = plane(120, 60, |x, y| {
            if x < 60 {
                (x * 3 + y) as u8
            } else {
                ((x * 7 + y * 13) % 251) as u8
            }
        });
        let piece = plane(20, 20, |x, y| (((x + 70) * 7 + (y + 20) * 13) % 251) as u8);
        let (x, score) = best_x(&bg, &piece, 20, 0, 100).unwrap();
        assert_eq!(x, 70);
        assert!(score > 0.99, "score {score}");
    }

    #[test]
    fn a_candidate_that_does_not_fit_is_skipped() {
        // The background is 28 wide and 30 tall, so a 20 wide piece fits from x 0 to 8 and its
        // rows from 0 to 10; a candidate that runs off the right edge or the bottom is skipped
        // rather than scored. The piece holds few distinct values, so the best score is exact.
        let bg = plane(28, 30, |x, y| (((x * 13) ^ (y * 7)) % 5) as u8 * 51);
        let piece = plane(20, 20, |x, y| (((x * 13) ^ (y * 7)) % 5) as u8 * 51);
        assert!(score_at(&bg, &piece, 0, 9).is_nan());
        assert!(score_at(&bg, &piece, 11, 0).is_nan());
        assert!(best_x(&bg, &piece, 0, 9, 20).is_none());
        assert_eq!(best_x(&bg, &piece, 0, 0, 8).unwrap().0, 0);
    }

    #[test]
    fn the_answer_is_the_css_distance_a_drag_covers() {
        assert_eq!(slide_answer(172, 40, 1.0), Some(132.0));
        assert_eq!(slide_answer(172, 40, 0.5), Some(66.0));
        assert_eq!(slide_answer(40, 40, 1.0), None);
        assert_eq!(slide_answer(30, 40, 1.0), None);
        assert_eq!(slide_answer(50, 1, 0.0), None);
        assert_eq!(slide_answer(50, 1, f64::NAN), None);
    }

    #[test]
    fn an_unknown_image_is_a_sentence_not_a_panic() {
        assert_eq!(format(b""), None);
        assert_eq!(format(b"GIF89a"), None);
        assert_eq!(format(b"\x89PNG\r\n\x1a\nrest"), Some("png"));
        assert_eq!(format(&[0xFF, 0xD8, 0xFF, 0xD9]), Some("jpeg"));
        assert!(decode(b"").is_err());
        // A header that says PNG but holds no image: the decoder says so, and nothing panics.
        assert!(
            decode(b"\x89PNG\r\n\x1a\ntruncated")
                .unwrap_err()
                .contains("png")
        );
    }

    #[test]
    fn a_png_decodes_to_its_luma() {
        // Two columns, black and white: the luma of each is exact whatever the encoder's gamma.
        let mut png = Vec::new();
        {
            use image::ImageEncoder;
            let encoder = image::codecs::png::PngEncoder::new(&mut png);
            encoder
                .write_image(
                    &[0u8, 0, 0, 255, 255, 255],
                    2,
                    1,
                    image::ExtendedColorType::Rgb8,
                )
                .unwrap();
        }
        let gray = decode(&png).expect("a two pixel PNG decodes");
        assert_eq!((gray.width, gray.height), (2, 1));
        assert_eq!(gray.pixels.len(), 2);
        assert!(gray.pixels[0] < 16, "black column {}", gray.pixels[0]);
        assert!(gray.pixels[1] > 239, "white column {}", gray.pixels[1]);
    }
}
