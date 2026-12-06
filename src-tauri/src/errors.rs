// Clear error messages.
// Every error is reduced to one of the codes, the player sees simple text
// (technical details go to the launcher log).

use serde::Serialize;

use crate::i18n::t;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Code {
    Offline,
    Unavailable,
    Auth,
    Maintenance,
    Disk,
    Locked,
    Corrupt,
    Java,
    Busy,
    Unknown,
}

impl Code {
    fn key(self) -> &'static str {
        match self {
            Code::Offline => "offline",
            Code::Unavailable => "unavailable",
            Code::Auth => "auth",
            Code::Maintenance => "maintenance",
            Code::Disk => "disk",
            Code::Locked => "locked",
            Code::Corrupt => "corrupt",
            Code::Java => "java",
            Code::Busy => "busy",
            Code::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone)]
pub struct LErr {
    pub code: Code,
    pub message: String,
    /// Technical cause (for the log and "details")
    pub cause: Option<String>,
}

pub type LResult<T> = Result<T, LErr>;

impl LErr {
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        LErr { code, message: message.into(), cause: None }
    }
    pub fn with_cause(mut self, cause: impl std::fmt::Display) -> Self {
        self.cause = Some(cause.to_string());
        self
    }
    /// Full text for the log
    pub fn full(&self) -> String {
        match &self.cause {
            Some(c) => format!("{}\n  причина: {}", self.message, c),
            None => self.message.clone(),
        }
    }
}

impl std::fmt::Display for LErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// What kind of file error it is
pub fn io_code(e: &std::io::Error) -> Code {
    use std::io::ErrorKind::*;
    match e.raw_os_error() {
        // Windows: ERROR_HANDLE_DISK_FULL, ERROR_DISK_FULL; Linux: ENOSPC
        Some(39) | Some(112) if cfg!(windows) => return Code::Disk,
        Some(28) if !cfg!(windows) => return Code::Disk,
        // Windows: sharing violation / lock violation
        Some(32) | Some(33) if cfg!(windows) => return Code::Locked,
        _ => {}
    }
    match e.kind() {
        PermissionDenied => Code::Locked,
        _ => Code::Unknown,
    }
}

impl From<std::io::Error> for LErr {
    fn from(e: std::io::Error) -> Self {
        LErr::new(io_code(&e), e.to_string())
    }
}

impl From<reqwest::Error> for LErr {
    fn from(e: reqwest::Error) -> Self {
        let code = if e.is_connect() || e.is_timeout() || e.is_request() || e.is_body() {
            Code::Offline
        } else {
            Code::Unknown
        };
        LErr::new(code, e.to_string())
    }
}

impl From<serde_json::Error> for LErr {
    fn from(e: serde_json::Error) -> Self {
        LErr::new(Code::Unknown, e.to_string())
    }
}

impl From<String> for LErr {
    fn from(s: String) -> Self {
        LErr::new(Code::Unknown, s)
    }
}

impl From<&str> for LErr {
    fn from(s: &str) -> Self {
        LErr::new(Code::Unknown, s)
    }
}

impl From<zip::result::ZipError> for LErr {
    fn from(e: zip::result::ZipError) -> Self {
        LErr::new(Code::Corrupt, e.to_string())
    }
}

#[derive(Serialize, Clone)]
pub struct Described {
    pub code: Code,
    pub message: String,
    pub detail: String,
}

/// Error for the interface: simple text, code and technical details
pub fn describe(err: &LErr) -> Described {
    let raw = err.full();
    // For maintenance we show the administration's text, if there is one
    let message = if err.code == Code::Maintenance && !err.message.is_empty() && err.message != "maintenance" {
        err.message.clone()
    } else {
        t(&format!("fe.{}", err.code.key()))
    };
    let detail = if raw == message { String::new() } else { raw };
    Described { code: err.code, message, detail }
}

pub fn busy(message: String) -> Described {
    Described { code: Code::Busy, message, detail: String::new() }
}
