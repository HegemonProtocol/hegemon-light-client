//! Offline reference tests only. No host process, browser API or network.
#![cfg(test)]
#![forbid(unsafe_code)]
#[path = "../../src/body.rs"]
mod body;
#[path = "../../wallet-browser/src/session.rs"]
mod session;
#[path = "../../wallet-browser/src/spend.rs"]
mod spend;
mod tests;

use session::{Error, Result};
