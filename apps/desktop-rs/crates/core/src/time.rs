//! Instants, as the TypeScript app and the server handle them: milliseconds since the Unix epoch
//! in memory, ISO 8601 in UTC with milliseconds (`2026-11-08T09:00:00.000Z`) on the wire.

use ::time::OffsetDateTime;
use ::time::format_description::well_known::Rfc3339;

/// Milliseconds since the Unix epoch.
pub type Ms = i64;

pub const SECOND_MS: Ms = 1_000;
pub const MINUTE_MS: Ms = 60 * SECOND_MS;
pub const HOUR_MS: Ms = 60 * MINUTE_MS;
pub const DAY_MS: Ms = 24 * HOUR_MS;

/// In a millisecond.
const NANOS: i128 = 1_000_000;

/// The time source; tests pass a fake one.
pub trait Clock {
    fn now(&self) -> Ms;
}

/// The computer's clock.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Ms {
        let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        match since {
            Ok(d) => i64::try_from(d.as_millis()).unwrap_or(i64::MAX),
            // A clock set before 1970: count backwards, like JavaScript's Date.
            Err(e) => -i64::try_from(e.duration().as_millis()).unwrap_or(i64::MAX),
        }
    }
}

/// `2026-11-08T09:00:00.000Z`. An instant no calendar date can hold gives the epoch.
pub fn iso(ms: Ms) -> String {
    let at = OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * NANOS).unwrap_or(OffsetDateTime::UNIX_EPOCH);
    let (year, month, day) = at.to_calendar_date();
    let (hour, minute, second, milli) = at.to_hms_milli();
    format!("{year:04}-{:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z", u8::from(month))
}

/// The instant an ISO 8601 string names (with `Z` or an offset), or `None`.
pub fn parse_iso(text: &str) -> Option<Ms> {
    let at = OffsetDateTime::parse(text, &Rfc3339).ok()?;
    at.unix_timestamp_nanos().div_euclid(NANOS).try_into().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_is_utc_with_milliseconds_and_reads_back() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        let at = parse_iso("2026-11-08T09:00:00.120Z").unwrap();
        assert_eq!(iso(at), "2026-11-08T09:00:00.120Z");
        assert_eq!(parse_iso("1969-12-31T23:59:59.999Z"), Some(-1));
        assert_eq!((iso(-1).as_str(), iso(i64::MAX).as_str()), ("1969-12-31T23:59:59.999Z", "1970-01-01T00:00:00.000Z"));
        assert_eq!(parse_iso("2026-11-08T10:00:00+01:00"), parse_iso("2026-11-08T09:00:00Z"));
    }

    #[test]
    fn what_is_not_an_instant_is_none() {
        for text in ["", "2026-11-08", "yesterday", "2026-13-01T00:00:00Z", "NaN"] {
            assert_eq!(parse_iso(text), None, "{text}");
        }
    }
}
