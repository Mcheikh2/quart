//! What went wrong, on the error output: seen in a terminal, kept nowhere. What is logged never
//! holds a key, a signed link, a window title or anything typed.

use log::{LevelFilter, Log, Metadata, Record};

struct Stderr;

/// Quart's own messages, and only the warnings of what it is built with.
fn wanted(target: &str) -> LevelFilter {
    if target.starts_with("quart") { LevelFilter::Info } else { LevelFilter::Warn }
}

impl Log for Stderr {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.level() <= wanted(metadata.target())
    }

    fn log(&self, record: &Record<'_>) {
        if self.enabled(record.metadata()) {
            // Without a terminal there is nobody to tell: `eprintln!` would panic.
            let _ = std::io::Write::write_fmt(
                &mut std::io::stderr(),
                format_args!("{} [{}] {}\n", record.level(), record.target(), record.args()),
            );
        }
    }

    fn flush(&self) {}
}

pub fn init() {
    // Only fails when called twice.
    let _ = log::set_logger(&Stderr);
    log::set_max_level(LevelFilter::Info);
}
