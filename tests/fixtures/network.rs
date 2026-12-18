// Isolated CPU rehearsal from upstream config/mainnet/0.12/smzl-PROVISIONAL.*.
// Never included in the production module.
pub const GENESIS: &str = "0x2e409dc98fa26e44f4be3bd868f707ca478556d408f9bf2a46a75d7429c80ee0";
pub const INITIAL_BITS: u32 = 0x1e400000;
pub const GENESIS_MS: u64 = 1_797_525_720_000;
pub const CHAIN_ID: [u8; 32] = [
    16, 222, 196, 224, 6, 120, 201, 224, 245, 208, 10, 134, 207, 95, 130, 9, 101, 246, 239, 162, 8,
    93, 25, 244, 218, 232, 32, 205, 93, 8, 121, 65,
];
