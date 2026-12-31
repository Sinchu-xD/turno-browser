//! Reading a grid with a classifier that is already built, and what the caller does with a round
//! the policy will not answer.
//!
//! The pure pieces of a read (`tile_input`, `tta_tiles`, `round_decision`, `grid_tiles`) live in
//! `vision`, which needs tract just to exist. This module holds only what the grid API needs, so a
//! test can drive a whole read through any classifier, fake or real, with no ONNX file: the cuts,
//! the probabilities per tile averaged over their variations, the band policy across the round,
//! and a reload when a tile in the band (or a classifier that fails) leaves it unanswered.

use crate::image::{BandDecision, Gray, tile_grid};
use crate::vision::{TILE_SIZE, VisionConfig, average_over_variations, round_decision, tta_tiles};

/// The most tiles one read cuts: a reCAPTCHA grid is a handful of tiles per side, and a caller
/// over this asks for work no puzzle needs.
pub const MAX_TILES: u32 = 64;

/// The most grid reads one answer asks for in all: reload beats a guess, but a stream that keeps
/// landing in the band is not helped by reading more of it.
pub const MAX_READS: usize = 3;

/// What a grid read asks of the classifier: the raw answer for one image, one value per category
/// in the model's order, each clipped to 0 to 1. [`crate::vision::TileModel`] wraps
/// `classify_tile`, so the fake in a test and the model in the addon take the same path.
pub trait TileClassifier {
    fn classify(&self, tile: &Gray) -> Result<Vec<f64>, String>;
}

impl TileClassifier for crate::vision::TileModel {
    fn classify(&self, tile: &Gray) -> Result<Vec<f64>, String> {
        self.augmented(tile)
    }
}

/// A value as a probability: NaN is 0, anything outside 0 to 1 is clipped (a model whose head is
/// not a sigmoid, or a test's out-of-range answer).
pub fn as_probability(raw: f64) -> f64 {
    if raw.is_nan() {
        0.0
    } else {
        raw.clamp(0.0, 1.0)
    }
}

/// The grid check before a tile is cut: at least one row and one column, no more than
/// [`MAX_TILES`], and a category inside the model's answers.
pub fn check_grid(
    rows: u32,
    cols: u32,
    category: usize,
    config: VisionConfig,
) -> Result<(), String> {
    if rows == 0 || cols == 0 {
        return Err("a grid has at least one row and one column".to_string());
    }
    if rows.saturating_mul(cols) > MAX_TILES {
        return Err(format!(
            "{rows} by {cols} is over the {MAX_TILES} tiles a grid read cuts"
        ));
    }
    if category >= config.categories {
        return Err(format!(
            "category {category} is past the model's {}",
            config.categories
        ));
    }
    Ok(())
}

/// The classifier's answer for one tile, checked, clipped and averaged over the tile's
/// variations: one clamp per answer and then the average, never the reverse, so a value outside
/// the range does not reach the average raw.
pub fn read_tile(
    classifier: &impl TileClassifier,
    tile: &Gray,
    category: usize,
    config: VisionConfig,
) -> Result<f64, String> {
    check_grid(1, 1, category, config)?;
    let variants = tta_tiles(tile, config.crop_tenths);
    if variants.is_empty() {
        return Err("a tile has no test-time variation".to_string());
    }
    let mut answers = Vec::with_capacity(variants.len());
    for variant in &variants {
        let raw = classifier.classify(variant)?;
        if raw.len() != config.categories {
            return Err(format!(
                "the classifier answers {} values and the policy expects {}",
                raw.len(),
                config.categories
            ));
        }
        answers.push(raw.into_iter().map(as_probability).collect());
    }
    Ok(average_over_variations(&answers, category))
}

/// The score of every tile of the grid, row-major, each for the category asked and averaged over
/// its variations. Every error leaves no round: a grid cut short is not an answer.
pub fn read_scores(
    classifier: &impl TileClassifier,
    image: &Gray,
    rows: u32,
    cols: u32,
    category: usize,
    config: VisionConfig,
) -> Result<Vec<f64>, String> {
    check_grid(rows, cols, category, config)?;
    if image.width == 0 || image.height == 0 {
        return Err("an image has at least one pixel".to_string());
    }
    // A grid with more rows or columns than the image has pixels cuts cells of no size, and the
    // policy would answer a round of zeros rather than refuse it.
    if cols > image.width || rows > image.height {
        return Err(format!(
            "a {rows} by {cols} grid does not fit a {} by {} image",
            image.width, image.height
        ));
    }
    let mut scores = Vec::with_capacity(tile_count(rows, cols));
    for row in 0..rows {
        for col in 0..cols {
            let tile =
                tile_grid(image, rows, cols, row, col, TILE_SIZE as u32).ok_or_else(|| {
                    format!("the cell at row {row}, column {col} of {rows} by {cols} cuts no tile")
                })?;
            scores.push(read_tile(classifier, &tile, category, config)?);
        }
    }
    Ok(scores)
}

/// The tiles of a grid, as a number `u64` holds whatever the sides.
pub fn tile_count(rows: u32, cols: u32) -> usize {
    (u64::from(rows) * u64::from(cols)) as usize
}

/// A whole read: the score of every tile in row-major order and the policy across the round,
/// a reload when any tile stays in the band.
pub fn read_grid(
    classifier: &impl TileClassifier,
    image: &Gray,
    rows: u32,
    cols: u32,
    category: usize,
    config: VisionConfig,
) -> Result<(Vec<f64>, BandDecision), String> {
    let scores = read_scores(classifier, image, rows, cols, category, config)?;
    let decision = round_decision(&scores, config);
    Ok((scores, decision))
}

/// What one answer is: the scores of the round that left the band and its flags, and how many
/// rounds were reloaded on the way.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    /// The score of every tile of the answered round, row-major.
    pub scores: Vec<f64>,
    /// One yes or no per tile of that round, from the policy.
    pub flags: Vec<bool>,
    /// How many rounds were reloaded before this one (in the band, or a failed read).
    pub reloads: usize,
}

/// Asks `attempt` for a round up to [`MAX_READS`] times. A round in the band is reloaded; so is a
/// read that fails, because the page hands a fresh grid either way and a retry on the same grid
/// would answer the old one. The first round that answers ends it.
pub fn answer(
    attempt: impl FnMut() -> Result<(Vec<f64>, BandDecision), String>,
) -> Result<Answer, String> {
    answer_within(attempt, MAX_READS)
}

/// [`answer`] with an explicit number of reads, at least one.
pub fn answer_within(
    mut attempt: impl FnMut() -> Result<(Vec<f64>, BandDecision), String>,
    reads: usize,
) -> Result<Answer, String> {
    let reads = reads.max(1);
    let mut last_error = None;
    for reloads in 0..reads {
        match attempt() {
            Ok((scores, BandDecision::Answer(flags))) => {
                // The flags are the policy's read of the scores, so both describe one round.
                if flags.len() != scores.len() {
                    return Err(format!(
                        "the policy decided {} tiles and {} were read",
                        flags.len(),
                        scores.len()
                    ));
                }
                return Ok(Answer {
                    scores,
                    flags,
                    reloads,
                });
            }
            Ok((_, BandDecision::Reload)) => last_error = None,
            Err(e) => last_error = Some(e),
        }
    }
    Err(last_error
        .unwrap_or_else(|| format!("every one of the {reads} grid reads landed in the band")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_grid_is_checked_before_anything_is_cut() {
        let config = VisionConfig::default();
        assert!(check_grid(0, 3, 0, config).is_err());
        assert!(check_grid(3, 0, 0, config).is_err());
        assert!(check_grid(9, 9, 0, config).is_err());
        assert!(check_grid(4, 4, 17, config).is_err());
        assert!(check_grid(4, 4, 16, config).is_ok());
        assert!(check_grid(8, 8, 0, config).is_ok());
        assert_eq!(tile_count(4, 4), 16);
    }

    #[test]
    fn a_value_outside_zero_to_one_is_clipped_and_a_nan_is_zero() {
        assert_eq!(as_probability(-0.2), 0.0);
        assert_eq!(as_probability(1.7), 1.0);
        assert_eq!(as_probability(f64::NAN), 0.0);
        assert_eq!(as_probability(0.4), 0.4);
    }
}
