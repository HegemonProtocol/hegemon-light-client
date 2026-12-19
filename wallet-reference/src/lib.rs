//! Offline reference tests only. No host process, browser API or network.
#![cfg(test)]
#![forbid(unsafe_code)]
#[path = "../../wallet-browser/src/spend.rs"]
mod amounts;
#[path = "../../src/body.rs"]
mod body;
mod session;
mod spend;
mod tests;

use session::{Error, Result};
