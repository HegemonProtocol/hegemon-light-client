//! Compact scanning and local proving in dedicated Chromium workers.
#![deny(unsafe_op_in_unsafe_fn)]
mod compact;
#[path = "../../src/compact_wire.rs"]
mod compact_wire;
mod network;
mod payments;
mod session;
mod spend;
#[path = "../../src/thin_wire.rs"]
mod thin_wire;

use serde_json::json;
use session::{Error, Result, Session};
use std::cell::{OnceCell, RefCell};
use zeroize::Zeroize;

#[derive(Default)]
struct Engine {
    binding: OnceCell<session::Binding>,
    state: Option<Session>,
    input: Vec<u8>,
    reply: Vec<u8>,
}

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::default());
}

// Scans and proofs each use the dedicated wallet worker plus up to three
// preloaded subworkers. Non-isolated contexts request just the caller.
#[no_mangle]
pub extern "C" fn init_pool(threads: usize) -> usize {
    assert!((1..=4).contains(&threads));
    rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .stack_size(8 << 20)
        .use_current_thread()
        .build_global()
        .expect("wallet worker pool");
    rayon::current_num_threads()
}

#[no_mangle]
pub extern "C" fn allocate(size: usize) -> *mut u8 {
    ENGINE.with_borrow_mut(|e| {
        assert!(size <= 128 << 20);
        e.input.zeroize();
        e.input.resize(size, 0);
        e.input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn run(json_len: usize) -> usize {
    ENGINE.with_borrow_mut(|e| {
        let (message, store) = e.input.split_at(json_len);
        let result = serde_json::from_slice(message)
            .map_err(|_| Error("invalid"))
            .and_then(|req| session::handle(store, &mut e.state, req, &e.binding));
        e.input.zeroize();
        let reply = match result {
            Ok(value) => json!({"ok":value}),
            Err(Error(code)) => json!({"error":code}),
        };
        e.reply.zeroize();
        e.reply = serde_json::to_vec(&reply).expect("wallet reply");
        e.reply.len()
    })
}

#[no_mangle]
pub extern "C" fn reply_ptr() -> *const u8 {
    ENGINE.with_borrow(|e| e.reply.as_ptr())
}
