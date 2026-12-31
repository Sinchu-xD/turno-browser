//! The grid read without a model file: a fake classifier answers each tile from what the tile
//! shows, so the cuts, the averaging over variations, the band policy and the reload path are all
//! exercised on their own. The real graph is covered by `tests/vision.rs`.

#![cfg(feature = "vision")]

use std::cell::RefCell;
use std::path::Path;

use turno_captcha_core::image::{BandDecision, Gray};
use turno_captcha_core::vision::{VisionConfig, grid_tiles, round_decision, tta_tiles};
use turno_captcha_core::vision_read::{
    MAX_READS, TileClassifier, answer, answer_within, read_grid, read_scores, read_tile,
};

/// A classifier with no graph: its one answer is the tile's mean, and every other answer is the
/// answer shifted by 0.1 per category.
struct MeanOf;

impl TileClassifier for MeanOf {
    fn classify(&self, tile: &Gray) -> Result<Vec<f64>, String> {
        let mean = tile.pixels.iter().map(|&v| f64::from(v)).sum::<f64>()
            / (tile.pixels.len().max(1) as f64);
        Ok(vec![mean / 255.0, (mean / 255.0 - 0.1).max(0.0)])
    }
}

/// A 2 by 2 grid of solid cells: 0, 64, 128 and 192, row-major.
fn four_cells() -> Gray {
    let mut pixels = Vec::with_capacity(64 * 64);
    for y in 0..64u32 {
        for x in 0..64u32 {
            pixels.push(((y / 32) * 2 + x / 32) as u8 * 64);
        }
    }
    Gray {
        width: 64,
        height: 64,
        pixels,
    }
}

fn categories(n: usize) -> VisionConfig {
    VisionConfig {
        categories: n,
        ..VisionConfig::default()
    }
}

fn close(a: f64, b: f64) {
    assert!((a - b).abs() < 1e-6, "{a} is not {b}");
}

#[test]
fn a_grid_reads_every_tile_in_order_and_scores_the_category_asked() {
    let (scores, decision) = read_grid(&MeanOf, &four_cells(), 2, 2, 0, categories(2))
        .expect("a fake classifier reads a 2 by 2 grid");
    assert_eq!(scores.len(), 4);
    // The first category is the tile's own mean: solid cells average to themselves.
    for (score, want) in scores.iter().zip([0.0, 64.0, 128.0, 192.0]) {
        close(*score, want / 255.0);
    }
    // 128 is in the band, so the round reloads rather than answer it.
    assert_eq!(decision, BandDecision::Reload);
    // The second category is 0.1 lower: 192 lands at 0.63, still inside the band (0.35 to 0.65 is
    // inclusive), and 64 falls just under it.
    let (second, decision) = read_grid(&MeanOf, &four_cells(), 2, 2, 1, categories(2)).unwrap();
    close(second[3], 192.0 / 255.0 - 0.1);
    assert_eq!(decision, BandDecision::Reload);
}

#[test]
fn a_round_clear_of_the_band_answers_one_flag_per_tile() {
    // The scores the round reads, then a band placed around them rather than assumed.
    let config = categories(2);
    let (scores, decision) = read_grid(&MeanOf, &four_cells(), 2, 2, 0, config).unwrap();
    assert_eq!(decision, BandDecision::Reload, "{scores:?}");
    let lowest = scores.iter().copied().fold(f64::INFINITY, f64::min);
    let highest = scores.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    // A band that misses every score answers the round, one flag per tile at the threshold. Two
    // thresholds over the same scores show the flags follow the scores and nothing else.
    let misses = highest.min(0.98) + 0.01;
    for threshold in [0.1, 0.6] {
        let clear = VisionConfig {
            band_low: misses,
            band_high: (misses + 0.005).min(0.995),
            threshold,
            ..config
        };
        let want: Vec<bool> = scores.iter().map(|&s| s >= threshold).collect();
        let (again, decision) = read_grid(&MeanOf, &four_cells(), 2, 2, 0, clear).unwrap();
        assert_eq!(again, scores, "the same grid reads the same scores");
        assert_eq!(
            decision,
            BandDecision::Answer(want),
            "threshold {threshold}"
        );
    }
    // A band that holds every score reloads: the round has a tile it cannot tell.
    let wide = VisionConfig {
        band_low: 0.0,
        band_high: highest.max(lowest) + 0.01,
        ..config
    };
    assert_eq!(
        read_grid(&MeanOf, &four_cells(), 2, 2, 0, wide).unwrap().1,
        BandDecision::Reload
    );
}

#[test]
fn a_tile_is_read_once_per_variation() {
    // `read_tile` asks the classifier for each of the tile's variations and averages the asks: a
    // classifier that answers 1/4, 2/4, 3/4 and 4/4 in order leaves 10/16, and one that asked the
    // tile once would have left 1/4.
    struct Counted(std::cell::Cell<u32>);
    impl TileClassifier for Counted {
        fn classify(&self, _tile: &Gray) -> Result<Vec<f64>, String> {
            let n = self.0.get() + 1;
            self.0.set(n);
            Ok(vec![f64::from(n) / 4.0])
        }
    }
    let tile = Gray {
        width: 4,
        height: 4,
        pixels: vec![128; 16],
    };
    let counted = Counted(std::cell::Cell::new(0));
    // Each answer is a single value in 0 to 1; the four are (1 + 2 + 3 + 4) / 16.
    let score = read_tile(&counted, &tile, 0, categories(1)).unwrap();
    close(score, (1.0 + 2.0 + 3.0 + 4.0) / 16.0);
    assert_eq!(counted.0.get(), 4, "one ask per variation");
}

#[test]
fn a_failing_classifier_fails_the_grid_read() {
    struct Fails;
    impl TileClassifier for Fails {
        fn classify(&self, _tile: &Gray) -> Result<Vec<f64>, String> {
            Err("the model did not run".to_string())
        }
    }
    struct WrongCount;
    impl TileClassifier for WrongCount {
        fn classify(&self, _tile: &Gray) -> Result<Vec<f64>, String> {
            Ok(vec![0.9])
        }
    }
    let err = read_grid(&Fails, &four_cells(), 2, 2, 0, categories(2)).unwrap_err();
    assert!(err.contains("did not run"), "{err}");
    let err = read_grid(&WrongCount, &four_cells(), 2, 2, 0, categories(2)).unwrap_err();
    assert!(err.contains("expects 2"), "{err}");
    // The grid checks come before any tile is cut: no read happened.
    assert!(read_scores(&Fails, &four_cells(), 0, 2, 0, categories(2)).is_err());
    assert!(read_scores(&Fails, &four_cells(), 2, 2, 2, categories(2)).is_err());
    let tiny = Gray {
        width: 1,
        height: 1,
        pixels: vec![0],
    };
    let err = read_scores(&Fails, &tiny, 2, 2, 0, categories(2)).unwrap_err();
    assert!(err.contains("does not fit"), "{err}");
}

#[test]
fn a_value_outside_the_probability_range_is_clipped_before_averaging() {
    // A head without a sigmoid, answering 3.0 on every variation of the bright tile: clipped per
    // answer, (1 + 1 + 1 + 1) / 4; averaged raw, 3.0.
    struct High;
    impl TileClassifier for High {
        fn classify(&self, _tile: &Gray) -> Result<Vec<f64>, String> {
            Ok(vec![3.0])
        }
    }
    // And -1.0 every time: clipped, 0.
    struct Low;
    impl TileClassifier for Low {
        fn classify(&self, _tile: &Gray) -> Result<Vec<f64>, String> {
            Ok(vec![-1.0])
        }
    }
    let tile = Gray {
        width: 8,
        height: 8,
        pixels: (0..64).map(|i| (i * 4) as u8).collect(),
    };
    assert_eq!(
        tta_tiles(&tile, 5).len(),
        4,
        "upright, flip, and a centre crop of each"
    );
    close(read_tile(&High, &tile, 0, categories(1)).unwrap(), 1.0);
    close(read_tile(&Low, &tile, 0, categories(1)).unwrap(), 0.0);
    // A value outside the range in the round the grid reads is clipped the same way.
    let (scores, decision) = read_grid(&Half, &four_cells(), 2, 2, 0, categories(1)).unwrap();
    assert!(scores.iter().all(|s| (0.0..=1.0).contains(s)), "{scores:?}");
    assert_eq!(decision, BandDecision::Answer(vec![true; 4]));
}

/// Answers 5.0 for every image, as a head with no sigmoid would.
struct Half;
impl TileClassifier for Half {
    fn classify(&self, _tile: &Gray) -> Result<Vec<f64>, String> {
        Ok(vec![5.0])
    }
}

/// A policy read folded into the classifier's stub: an attempt hands back its scores and what the
/// policy makes of them, as the addon's caller does.
fn round(scores: Vec<f64>) -> Result<(Vec<f64>, BandDecision), String> {
    let decision = round_decision(&scores, VisionConfig::default());
    Ok((scores, decision))
}

#[test]
fn a_round_in_the_band_is_reloaded_and_the_next_one_answers() {
    let attempts = RefCell::new(0);
    let out = answer(|| {
        let mut n = attempts.borrow_mut();
        *n += 1;
        if *n == 1 {
            round(vec![0.9, 0.5, 0.1])
        } else {
            round(vec![0.9, 0.2, 0.1])
        }
    })
    .expect("the second round leaves the band");
    assert_eq!(out.reloads, 1);
    assert_eq!(out.scores, vec![0.9, 0.2, 0.1]);
    assert_eq!(*attempts.borrow(), 2);
}

#[test]
fn a_stream_that_never_leaves_the_band_stops_at_the_last_read() {
    let attempts = RefCell::new(0);
    let err = answer(|| {
        *attempts.borrow_mut() += 1;
        round(vec![0.5, 0.9])
    })
    .expect_err("three rounds in the band are no answer");
    assert!(err.contains("landed in the band"), "{err}");
    assert_eq!(*attempts.borrow(), MAX_READS);
}

#[test]
fn a_failed_read_is_reloaded_and_the_last_failure_is_the_error() {
    let attempts = RefCell::new(0);
    let out = answer(|| {
        let mut n = attempts.borrow_mut();
        *n += 1;
        match *n {
            1 => Err("the tab went away".to_string()),
            2 => round(vec![0.5]),
            _ => round(vec![0.1, 0.95]),
        }
    })
    .expect("the third read answers");
    assert_eq!(out.reloads, 2, "a failure and a band both reload");
    assert_eq!(out.scores, vec![0.1, 0.95]);

    let err =
        answer(|| Err::<(Vec<f64>, BandDecision), String>("no model".to_string())).unwrap_err();
    assert_eq!(err, "no model");
    let err = answer_within(|| round(vec![0.5]), 1).unwrap_err();
    assert!(err.contains("every one of the 1"), "{err}");
}

#[test]
fn an_answer_whose_flags_are_not_one_per_tile_is_refused() {
    let err = answer(|| Ok((vec![0.1, 0.2], BandDecision::Answer(vec![false])))).unwrap_err();
    assert!(err.contains("decided 1 tiles and 2 were read"), "{err}");
}

#[test]
fn the_test_graph_is_read_through_the_same_path_as_a_fake() {
    // The same graph `tests/vision.rs` uses, now through the grid API: the clips and the averaging
    // are the model's own, and the policy answers the third category, which is the graph's bias.
    use turno_captcha_core::vision::TileModel;
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tile_test.onnx");
    let model = TileModel::from_path(&path, 32, categories(3)).expect("the test model loads");
    let (scores, decision) = read_grid(&model, &four_cells(), 2, 2, 2, categories(3)).unwrap();
    assert_eq!(decision, BandDecision::Answer(vec![false; 4]));
    // The third category puts every tile under the band, so the graph answers instead of the
    // addon reloading; each score is the one the grid read gives that tile on its own.
    let tiles = grid_tiles(&four_cells(), 2, 2, 32);
    for (tile, score) in tiles.iter().zip(&scores) {
        let want = read_tile(&model, tile, 2, categories(3)).unwrap();
        close(*score, want);
        assert!(*score < 0.35, "under the band: {score}");
    }
    assert!(
        scores.windows(2).all(|w| w[0] != w[1]),
        "four different cells: {scores:?}"
    );
    // The tiles the core cuts are the same four, row-major.
    let means: Vec<u8> = grid_tiles(&four_cells(), 2, 2, 32)
        .iter()
        .map(|t| (t.pixels.iter().map(|&v| u32::from(v)).sum::<u32>() / 1024) as u8)
        .collect();
    assert_eq!(means, vec![0, 64, 128, 192]);
}
