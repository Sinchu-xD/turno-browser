use criterion::{Criterion, Throughput};
use std::hint::black_box;
use turno_redactor::Matcher;

// A stable symbol for Callgrind to exclude startup and fixture construction.
#[inline(never)]
#[unsafe(export_name = "turno_build")]
fn build(needles: &[&[u16]]) -> Matcher {
    Matcher::new(black_box(needles))
}

#[inline(never)]
#[unsafe(export_name = "turno_find")]
fn scan(matcher: &Matcher, text: &[u16]) {
    black_box(matcher.find(black_box(text)));
}

fn main() {
    let words: Vec<Vec<u16>> = (0..4096)
        .map(|i| format!("field-{i:04}").encode_utf16().collect())
        .collect();
    let needles: Vec<_> = words.iter().map(Vec::as_slice).collect();
    if std::env::args().any(|arg| arg == "--instructions-build") {
        black_box(build(&needles[..256]));
        return;
    }
    let matcher = Matcher::new(&needles[..256]);
    let text = "field-0101 / field-9999 "
        .repeat(4096)
        .encode_utf16()
        .collect::<Vec<_>>();
    if std::env::args().any(|arg| arg == "--instructions-find") {
        scan(&matcher, &text);
        return;
    }
    let mut c = Criterion::default().configure_from_args();
    let mut builds = c.benchmark_group("build");
    for size in [16, 256, 4096] {
        builds.throughput(Throughput::Elements(size as u64));
        builds.bench_function(size.to_string(), |b| b.iter(|| build(&needles[..size])));
    }
    builds.finish();
    let mut group = c.benchmark_group("find");
    for size in [256, 16384, text.len()] {
        group.throughput(Throughput::Elements(size as u64));
        group.bench_function(size.to_string(), |b| {
            b.iter(|| scan(&matcher, &text[..size]))
        });
    }
}
