//! The local tile model on the Node boundary: one call reads a whole grid with an installed ONNX
//! model and answers one score per tile.
//!
//! The model is loaded once per call. Loading is the expensive half and reading a grid is a dozen
//! tiles, so the addon keeps the loaded model between calls when its path and policy are the same
//! (`readGridRelease` drops it), and a caller that swaps models pays one load. The weights are
//! never shipped; the person installs a file, and a file that is not the model it claims is
//! refused by size or output rather than guessed at.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use napi::{Error, Result, bindgen_prelude::Buffer};
use napi_derive::napi;
use turno_captcha_core::image::Gray;
use turno_captcha_core::vision::{TILE_SIZE, TileModel, VisionConfig};
use turno_captcha_core::vision_read::{Answer, answer};

fn native_input() -> Error {
    Error::from_reason("NATIVE_INPUT")
}

/// The policy and the model a call asked for, rounded to what [`VisionConfig`] holds.
#[derive(Clone, PartialEq)]
struct Policy {
    categories: usize,
    band_low: f64,
    band_high: f64,
    threshold: f64,
    crop_tenths: u32,
}

impl Policy {
    fn to_config(&self) -> VisionConfig {
        VisionConfig {
            categories: self.categories,
            band_low: self.band_low,
            band_high: self.band_high,
            threshold: self.threshold,
            crop_tenths: self.crop_tenths,
        }
    }

    /// A finite fraction inside 0 to 1, or the input error.
    fn probability(v: f64) -> Result<f64> {
        if v.is_finite() && (0.0..=1.0).contains(&v) {
            Ok(v)
        } else {
            Err(native_input())
        }
    }
}

struct Loaded {
    path: PathBuf,
    policy: Policy,
    model: TileModel,
}

fn cache() -> &'static Mutex<Option<Loaded>> {
    static CACHE: OnceLock<Mutex<Option<Loaded>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// The model at `path` with `policy`, from the cache when it is the same file and policy.
fn model(path: PathBuf, policy: &Policy) -> Result<TileModel> {
    let mut slot = cache()
        .lock()
        .map_err(|_| Error::from_reason("NATIVE_PANIC"))?;
    if let Some(loaded) = slot.as_ref()
        && loaded.path == path
        && loaded.policy == *policy
    {
        return Ok(loaded.model.handle());
    }
    let config = policy.to_config();
    let loaded = TileModel::from_path(&path, TILE_SIZE, config)
        .map_err(|e| Error::from_reason(format!("NATIVE_MODEL: {e}")))?;
    let handle = loaded.handle();
    *slot = Some(Loaded {
        path,
        policy: policy.clone(),
        model: loaded,
    });
    Ok(handle)
}

/// One read of a grid: the scores per tile in row-major order, the flags the policy answers, and
/// how many rounds were reloaded first. A round that never left the band is an error.
#[napi(object)]
pub struct GridReading {
    /// One score per tile, row-major: the probability the tile shows the category asked.
    pub scores: Vec<f64>,
    /// One yes or no per tile, from the band policy.
    pub flags: Vec<bool>,
    /// How many rounds were reloaded before this one.
    pub reloads: u32,
    /// The categories the model answers.
    pub categories: u32,
}

fn reading(answer: Answer, categories: usize) -> GridReading {
    GridReading {
        scores: answer.scores,
        flags: answer.flags,
        reloads: answer.reloads as u32,
        categories: categories as u32,
    }
}

/// The gray plane a caller hands in: `width`, `height` as two little-endian `u32`, then one byte
/// per pixel row-major, as [`decode_gray`](super::decode_gray) writes it.
fn gray_from(pixels: &[u8], width: u32, height: u32) -> Result<Gray> {
    let len = u64::from(width).checked_mul(u64::from(height));
    if width == 0 || height == 0 || len != Some((pixels.len() - 8) as u64) {
        return Err(native_input());
    }
    if pixels[0..4] != width.to_le_bytes() || pixels[4..8] != height.to_le_bytes() {
        return Err(native_input());
    }
    Ok(Gray {
        width,
        height,
        pixels: pixels[8..].to_vec(),
    })
}

/// The gray plane a caller hands in, `width`, `height` and the pixels, checked against the size
/// it claims.
fn image(plane: &[u8]) -> Result<Gray> {
    let header = plane.get(0..8).ok_or_else(native_input)?;
    let width = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let height = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
    gray_from(plane, width, height)
}

/// The policy a caller passes, checked: three fractions 0 to 1 with the band's low under its high,
/// at least one category, and a crop the core can take (1 to 10 tenths).
#[allow(clippy::too_many_arguments)]
fn policy(
    categories: u32,
    band_low: f64,
    band_high: f64,
    threshold: f64,
    crop_tenths: u32,
) -> Result<Policy> {
    let policy = Policy {
        categories: categories as usize,
        band_low: Policy::probability(band_low)?,
        band_high: Policy::probability(band_high)?,
        threshold: Policy::probability(threshold)?,
        crop_tenths,
    };
    if policy.band_low >= policy.band_high
        || policy.categories == 0
        || !(1..=10).contains(&crop_tenths)
    {
        return Err(native_input());
    }
    Ok(policy)
}

/// Reads a grid with the model at `model_path`: `rows * cols` tiles cut from the gray plane and
/// scored for `category`, a round that lands in the band read again up to `MAX_READS` times in
/// all. Throws `NATIVE_INPUT` for a plane, grid or policy the core refuses and `NATIVE_MODEL` for
/// a model file it cannot load.
#[allow(clippy::too_many_arguments)]
#[napi(js_name = "readGrid")]
pub fn read_grid(
    model_path: String,
    plane: Buffer,
    rows: u32,
    cols: u32,
    category: u32,
    band_low: f64,
    band_high: f64,
    threshold: f64,
    categories: u32,
    crop_tenths: u32,
) -> Result<GridReading> {
    let policy = policy(categories, band_low, band_high, threshold, crop_tenths)?;
    let image = image(&plane)?;
    let loaded = model(PathBuf::from(model_path), &policy)?;
    let config = policy.to_config();
    let read = answer(|| {
        turno_captcha_core::vision_read::read_grid(
            &loaded,
            &image,
            rows,
            cols,
            category as usize,
            config,
        )
    })
    .map_err(|e| Error::from_reason(format!("NATIVE_INPUT: {e}")))?;
    Ok(reading(read, loaded.categories()))
}

/// The score of every tile without the policy: what the classifier answers for `category`,
/// averaged over each tile's test-time variations. The plane follows [`decode_gray`]'s layout.
#[napi(js_name = "scoreTiles")]
pub fn score_tiles(
    model_path: String,
    plane: Buffer,
    rows: u32,
    cols: u32,
    category: u32,
    categories: u32,
    crop_tenths: u32,
) -> Result<Vec<f64>> {
    let policy = policy(categories, 0.0, 1.0, 0.5, crop_tenths)?;
    let image = image(&plane)?;
    let loaded = model(PathBuf::from(model_path), &policy)?;
    let scores = turno_captcha_core::vision_read::read_scores(
        &loaded,
        &image,
        rows,
        cols,
        category as usize,
        policy.to_config(),
    )
    .map_err(|e| Error::from_reason(format!("NATIVE_INPUT: {e}")))?;
    Ok(scores)
}

/// Drops the loaded model: the next read loads the file again, and a file replaced on disk with
/// the same path and policy is read as it is now.
#[napi(js_name = "readGridRelease")]
pub fn read_grid_release() {
    if let Ok(mut slot) = cache().lock() {
        *slot = None;
    }
}
