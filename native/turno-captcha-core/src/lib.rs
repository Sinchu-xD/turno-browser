//! The pure half of turno's captcha and stealth stack: every decision a solver makes that needs
//! no browser, no clock and no file. The TypeScript twins live in
//! `packages/browser/src/captcha-core/` and the oracle in `test/native-plan.test.ts` runs both on
//! the same seeds; a function becomes the default only when the two agree.
//!
//! Floating point: `ln`, `exp` and `cos` come from the `libm` crate, not the platform's libm, so
//! every platform draws the same numbers. The pointer's physics is ported line by line from
//! `humanize.ts` and is held to a millionth of a pixel; the drag, the hold and the path are new,
//! and they snap coordinates so the two sides compare exactly.

#![forbid(unsafe_code)]

pub mod detect;
pub mod geometry;
pub mod plan;
pub mod rng;
pub mod signals;

pub use plan::{
    DragOptions, HoldOptions, Level, PlanRow, Point, Rect, plan_along, plan_drag, plan_hold,
};
pub use rng::{Persona, Rng};
