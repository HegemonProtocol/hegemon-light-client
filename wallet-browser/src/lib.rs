//! One instance per dedicated worker. Thin adds one opt-in disclosure of the
//! primary address decryption key. Drop the entire instance on error.
#![deny(unsafe_op_in_unsafe_fn)]
#[path = "../../src/body.rs"]
mod body;
mod compact;
#[path = "../../src/compact_wire.rs"]
mod compact_wire;
mod session;
mod spend;
mod thin;
#[path = "../../src/thin_wire.rs"]
mod thin_wire;

use serde_json::json;
use session::{Error, Result, Session};
use std::cell::RefCell;
use zeroize::Zeroize;

#[derive(Default)]
struct Engine {
    state: Option<Session>,
    input: Vec<u8>,
    reply: Vec<u8>,
    snapshot: Vec<u8>,
}

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::default());
}

// The dedicated wallet worker participates in the pool. Scanning uses
// just that worker. A proof can use up to three preloaded subworkers.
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
            .and_then(|req| session::handle(store, &mut e.state, req));
        e.input.zeroize();
        let snapshot = wallet::store::take_snapshot();
        e.snapshot.clear();
        let reply = match result {
            Ok(value) => {
                e.snapshot = snapshot.unwrap_or_default();
                json!({"ok":value})
            }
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

#[no_mangle]
pub extern "C" fn snapshot_ptr() -> *const u8 {
    ENGINE.with_borrow(|e| e.snapshot.as_ptr())
}

#[no_mangle]
pub extern "C" fn snapshot_len() -> usize {
    ENGINE.with_borrow(|e| e.snapshot.len())
}
