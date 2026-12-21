//! Hegemon v0.12 wallet creation and recovery for the extension.
//! A single-use worker owns one instance. No imports, randomness fallbacks,
//! file I/O, JS strings containing seeds, or outputs containing plaintext keys.

mod keys;
mod store;

use std::cell::RefCell;
use zeroize::Zeroize;

const FILE_SIZE: usize = 948;
const ADDRESS_SIZE: usize = 2672;
const BUFFER_SIZE: usize = FILE_SIZE + ADDRESS_SIZE;

#[derive(Debug, PartialEq, Eq)]
#[repr(u32)]
enum Error {
    Format = 1,
    Authentication = 2,
    Internal = 3,
    Passphrase = 4,
}

thread_local! {
    static IO: RefCell<[u8; BUFFER_SIZE]> = const { RefCell::new([0; BUFFER_SIZE]) };
}

#[no_mangle]
pub extern "C" fn wallet_buffer() -> *mut u8 {
    IO.with(|io| io.borrow_mut().as_mut_ptr())
}

// Input: 60 bytes from Web Crypto or an encrypted file, then UTF-8 at
// FILE_SIZE. Success: encrypted file followed by the ASCII address.
#[no_mangle]
pub extern "C" fn wallet_run(create: u32, password_len: usize) -> u32 {
    IO.with_borrow_mut(|buf| {
        let result = run(buf, create, password_len);
        buf.zeroize();
        match result {
            Ok((file, address)) if file.len() == FILE_SIZE && address.len() == ADDRESS_SIZE => {
                buf[..FILE_SIZE].copy_from_slice(&file);
                buf[FILE_SIZE..].copy_from_slice(address.as_bytes());
                0
            }
            Ok(_) => Error::Internal as u32,
            Err(error) => error as u32,
        }
    })
}

fn run(buf: &[u8], create: u32, len: usize) -> Result<(Vec<u8>, String), Error> {
    if !(1..=1024).contains(&len) {
        return Err(Error::Passphrase);
    }
    let password = &buf[FILE_SIZE..FILE_SIZE + len];
    let text = std::str::from_utf8(password).map_err(|_| Error::Passphrase)?;
    if text.contains(['\0', '\n', '\r']) || (create == 1 && text.trim().chars().count() < 12) {
        return Err(Error::Passphrase);
    }
    match create {
        1 => store::create(password, buf[..60].try_into().unwrap()),
        0 => {
            let file = &buf[..FILE_SIZE];
            Ok((file.to_vec(), store::open(password, file)?))
        }
        _ => Err(Error::Internal),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    const PASSWORD: &[u8] = b"disposable test passphrase";
    const NATIVE: &[u8; FILE_SIZE] = include_bytes!("../../tests/fixtures/wallet-v20.bin");
    const FRESH: &[u8; FILE_SIZE] = include_bytes!("../../tests/fixtures/wallet-v20-fresh.bin");

    #[test]
    fn reject_empty_entropy_and_wipe_failed_requests() {
        IO.with_borrow_mut(|io| {
            io[FILE_SIZE..FILE_SIZE + PASSWORD.len()].copy_from_slice(PASSWORD)
        });
        assert_eq!(wallet_run(1, PASSWORD.len()), Error::Internal as u32);
        IO.with_borrow(|io| assert!(io.iter().all(|b| *b == 0)));
        IO.with_borrow_mut(|io| io.fill(42));
        for length in [0, 11, 1025, usize::MAX] {
            assert_eq!(wallet_run(1, length), Error::Passphrase as u32);
            IO.with_borrow(|io| assert!(io.iter().all(|b| *b == 0)));
        }
    }

    #[test]
    fn native_store_and_address() {
        let address = store::open(PASSWORD, NATIVE).unwrap();
        assert_eq!(store::open(PASSWORD, FRESH).unwrap(), address);
        assert_eq!(
            format!("{:x}", Sha256::digest(&address)),
            "00eac1b27a53374fc19dff1796537e17f31d28dec947c84fb453533b3178bab4"
        );
        // Reuse the public test vector's salt and nonce ONLY to compare
        // every byte with the native WalletStore fixture.
        let mut bytes = [42; 60];
        bytes[32..48].copy_from_slice(&NATIVE[12..28]);
        bytes[48..].copy_from_slice(&NATIVE[36..48]);
        let (backup, created) = store::create(PASSWORD, &bytes).unwrap();
        assert_eq!(address, created);
        assert_eq!(&backup, NATIVE);
    }

    #[test]
    fn reject_unknown_shapes_and_tampering() {
        for version in [21u32, 22, 23] {
            let mut newer = *FRESH;
            newer[..4].copy_from_slice(&version.to_le_bytes());
            assert_eq!(store::open(PASSWORD, &newer), Err(Error::Format));
        }
        assert_eq!(
            store::open(b"wrong password", FRESH),
            Err(Error::Authentication)
        );
        for offset in [0, 4, 28, 48] {
            let mut file = *NATIVE;
            file[offset] = 0xff;
            assert_eq!(store::open(PASSWORD, &file), Err(Error::Format));
        }
        assert_eq!(store::open(PASSWORD, &NATIVE[1..]), Err(Error::Format));
        let mut file = *NATIVE;
        file[56] ^= 1;
        assert_eq!(store::open(PASSWORD, &file), Err(Error::Authentication));
    }
}
