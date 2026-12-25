//! What a call to the server can end in, besides an answer.

/// Cloned freely: several waiters may share one failed request.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ClientError {
    /// The server answered with an error status; `code` is the `{ error }` code.
    #[error("Quart API error {status}: {code}")]
    Api { status: u16, code: String },
    /// The request never got a usable answer: offline, DNS, reset, timeout, or a 2xx whose body
    /// isn't Quart's (a hotel's sign-in page). Nothing is known about what the server did.
    #[error("{0}")]
    Network(String),
    /// The request failed the checks made here; nothing was sent.
    #[error("{0}")]
    Validation(String),
}

impl ClientError {
    pub fn api(status: u16, code: impl Into<String>) -> Self {
        Self::Api { status, code: code.into() }
    }

    pub fn network(message: impl Into<String>) -> Self {
        Self::Network(message.into())
    }

    pub fn is_network(&self) -> bool {
        matches!(self, Self::Network(_))
    }

    /// The HTTP status, when the server answered.
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Api { status, .. } => Some(*status),
            _ => None,
        }
    }

    /// The server's error code, when it answered.
    pub fn code(&self) -> Option<&str> {
        match self {
            Self::Api { code, .. } => Some(code),
            _ => None,
        }
    }

    /// The server answered this status with this code.
    pub fn is(&self, status: u16, code: &str) -> bool {
        matches!(self, Self::Api { status: s, code: c } if *s == status && c == code)
    }
}

pub type ClientResult<T> = Result<T, ClientError>;
