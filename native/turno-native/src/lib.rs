use napi::{
    Error, Result,
    bindgen_prelude::{Uint32Array, Utf16String},
};
use napi_derive::napi;
use std::panic::{AssertUnwindSafe, catch_unwind};
use turno_redactor::Matcher;

fn guarded<T>(run: impl FnOnce() -> T) -> Result<T> {
    catch_unwind(AssertUnwindSafe(run)).map_err(|_| Error::from_reason("NATIVE_PANIC"))
}

#[napi]
pub struct NativeMatcher(Matcher);

#[napi]
impl NativeMatcher {
    #[napi(constructor)]
    pub fn new(needles: Vec<Utf16String>) -> Result<Self> {
        if needles.iter().map(|s| s.len()).sum::<usize>() > 2_000_000 {
            return Err(Error::from_reason("NATIVE_INPUT"));
        }
        guarded(|| {
            let units: Vec<&[u16]> = needles.iter().map(|s| &s[..]).collect();
            Self(Matcher::new(&units))
        })
    }

    #[napi]
    pub fn find(&self, text: Utf16String) -> Result<Uint32Array> {
        guarded(|| self.0.find(&text).into())
    }
}
