//! One synchronous, bounded request per instance. JS copies bytes into
//! Rust-owned memory and reads the result before issuing the next request.

use std::cell::RefCell;

thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn reserve(size: usize) -> *mut u8 {
    if size == 0 || size > 69 * 1024 * 1024 {
        return std::ptr::null_mut();
    }
    BUFFER.with_borrow_mut(|buf| {
        buf.resize(size, 0);
        buf.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn verify(metadata_len: usize) -> *const u8 {
    BUFFER.with_borrow_mut(|buf| {
        let result = if metadata_len <= 128 * 1024 && metadata_len <= buf.len() {
            let (metadata, body) = buf.split_at(metadata_len);
            crate::dispatch(metadata, body)
        } else {
            Err("Invalid request length".to_string())
        };
        *buf = serde_json::to_vec(&result).expect("serializable result");
        buf.as_ptr()
    })
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    BUFFER.with_borrow(Vec::len)
}
