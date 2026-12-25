//! Durations as people read them (`packages/shared/src/format.ts`).

use crate::i18n::Locale;

/// `2 h 14` in French, `2h 14m` in English. Never negative.
pub fn format_duration(locale: Locale, seconds: i64) -> String {
    let total_minutes = seconds.max(0) / 60;
    let (h, m) = (total_minutes / 60, total_minutes % 60);
    match locale {
        Locale::Fr => format!("{h} h {m:02}"),
        Locale::En => format!("{h}h {m:02}m"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations_read_as_in_the_web_app() {
        assert_eq!(format_duration(Locale::Fr, 2 * 3600 + 14 * 60 + 59), "2 h 14");
        assert_eq!(format_duration(Locale::En, 2 * 3600 + 14 * 60), "2h 14m");
        assert_eq!(format_duration(Locale::Fr, 5 * 60), "0 h 05");
        assert_eq!(format_duration(Locale::En, -10), "0h 00m");
    }
}
