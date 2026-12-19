//! Chromium native messaging over stdin/stdout, one exclusive session per operation.
#![forbid(unsafe_code)]
#[path = "../../src/body.rs"]
mod body;
mod session;
mod spend;

use serde_json::json;
use std::{
    env,
    io::{self, Read, Write},
    path::Path,
};
use zeroize::Zeroizing;

#[derive(Debug)]
struct Error(&'static str);
impl From<&'static str> for Error {
    fn from(code: &'static str) -> Self {
        Self(code)
    }
}
impl From<wallet::WalletError> for Error {
    fn from(_: wallet::WalletError) -> Self {
        Self("wallet")
    }
}
type Result<T> = std::result::Result<T, Error>;

fn serve(dir: &Path, mut input: impl Read, mut out: impl Write) -> io::Result<()> {
    let mut state = None;
    let mut prefix = [0; 4];
    while input.read_exact(&mut prefix).is_ok() {
        let len = u32::from_ne_bytes(prefix) as usize;
        if !(2..=2 * 1024 * 1024 + 8192).contains(&len) {
            break;
        }
        let mut message = Zeroizing::new(vec![0u8; len]);
        input.read_exact(&mut message)?;
        let result = serde_json::from_slice(&message)
            .map_err(|_| Error("invalid"))
            .and_then(|req| session::handle(dir, &mut state, req));
        let failed = result.is_err();
        let reply = match result {
            Ok(value) => json!({"ok":value}),
            Err(Error(code)) => json!({"error":code}),
        };
        let buf = serde_json::to_vec(&reply)?;
        if buf.len() >= 1024 * 1024 {
            break;
        }
        out.write_all(&(buf.len() as u32).to_ne_bytes())?;
        out.write_all(&buf)?;
        out.flush()?;
        if failed {
            break;
        }
    }
    Ok(())
}
fn main() -> io::Result<()> {
    // The installer restricts Chrome's manifest and this executable to one
    // extension origin. No arguments can select a key or a storage path.
    let exe = env::current_exe()?;
    let dir = exe.parent().ok_or(io::ErrorKind::NotFound)?;
    let allowed = std::fs::read_to_string(dir.join("origin"))?;
    if env::args().nth(1).as_deref() != Some(allowed.trim()) {
        return Ok(());
    }
    serve(
        &dir.join("wallets"),
        io::stdin().lock(),
        io::stdout().lock(),
    )
}

#[cfg(test)]
mod tests;
