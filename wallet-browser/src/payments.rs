//! Compact note ownership checks and the existing encrypted payment journal.
use super::{
    network::Network,
    session::Session,
    spend,
    thin_wire::{Output, Snapshot, FORMAT},
    Error, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20poly1305::{
    aead::{Aead, AeadCore, KeyInit, OsRng},
    ChaCha20Poly1305,
};
use codec::{Decode, DecodeWithMemLimit, DecodeWithMemTracking, Encode};
use protocol_versioning::launch_reference_policy::LAUNCH_REFERENCE_WINDOW;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use synthetic_crypto::private_note_payload::NoteState;
use transaction_circuit::{
    constants::{FIELD_MODULUS_U64, MAX_IN_CIRCUIT_VALUE},
    private_spend::{self as relation, Digest, Note},
    smallwood_poseidon2_v8_coinbase::poseidon2_v8_note_tree_compress as compress,
};
use wallet::{
    poseidon2_v8_sync::Poseidon2V8OwnedNoteView,
    private_spend::{recover_private_spend_note, IssuedPrivateSpendAddresses},
    private_spend_build::{
        self as build, OutputRequest, SpendInput, SpendOperation, SpendReference,
    },
    ShieldedAddress, WalletStore,
};
use zeroize::Zeroizing;

#[derive(Encode, Decode, DecodeWithMemTracking)]
struct Attempt {
    id: [u8; 48],
    nullifiers: [Digest; 2],
    inputs: u8,
    acknowledged: bool,
    #[codec(skip)]
    recovery: Recovery,
}

// Preserve the original SCALE vector. Optional metadata is authenticated
// under the same wallet/network key. Old readers reject trailing bytes.
const RECOVERY_FORMAT: &[u8; 8] = b"HGNREL01";

#[derive(Default, Encode, Decode, DecodeWithMemTracking)]
struct Recovery {
    anchor: Option<(u64, [u8; 32])>,
    // For an explicit legacy override this is the height at confirmation.
    // For a known reference it must equal the last eligible block.
    released_from: Option<u64>,
}

impl Recovery {
    fn last_block(&self) -> Option<u64> {
        // The inclusion block's parent can be R + LAUNCH_REFERENCE_WINDOW.
        self.anchor?.0.checked_add(LAUNCH_REFERENCE_WINDOW + 1)
    }

    fn released_at(&self, height: u64) -> bool {
        self.released_from.is_some_and(|from| height >= from)
    }
}

struct Inventory {
    root: Digest,
    notes: Vec<Poseidon2V8OwnedNoteView>,
    immature: u128,
    maturity: Option<u64>,
    spent: BTreeSet<Digest>,
    transactions: BTreeMap<[u8; 48], [Digest; 2]>,
}

#[derive(Default)]
pub struct State {
    attempts: Vec<Attempt>,
    inventory: Option<Inventory>,
}

pub(super) fn local_cipher(store: &WalletStore, context: &str) -> Result<ChaCha20Poly1305> {
    let keys = store.derived_keys()?.ok_or("locked")?;
    let seed = Zeroizing::new(keys.spend.to_bytes());
    let key = Zeroizing::new(blake3::derive_key(context, seed.as_slice()));
    Ok(ChaCha20Poly1305::new((&*key).into()))
}

impl State {
    pub fn open(store: &WalletStore, network: Network, ledger: Option<String>) -> Result<Self> {
        let Some(encoded) = ledger else {
            return Ok(Self::default());
        };
        if encoded.len() > 2 << 20 {
            return Err(Error("storage"));
        }
        let data = STANDARD.decode(encoded).map_err(|_| "storage")?;
        let (nonce, body) = data.split_at_checked(12).ok_or("storage")?;
        let decrypted = Zeroizing::new(
            local_cipher(store, network.ledger_domain())?
                .decrypt(nonce.into(), body)
                .map_err(|_| "storage")?,
        );
        let mut bytes = decrypted.as_slice();
        let mut attempts =
            Vec::<Attempt>::decode_with_mem_limit(&mut bytes, 2 << 20).map_err(|_| "storage")?;
        if !bytes.is_empty() {
            bytes = bytes.strip_prefix(RECOVERY_FORMAT).ok_or("storage")?;
            for a in &mut attempts {
                let recovery = Recovery::decode(&mut bytes).map_err(|_| "storage")?;
                if recovery.anchor.is_some() {
                    let last = recovery.last_block().ok_or("storage")?;
                    if recovery.released_from.is_some_and(|from| from != last) {
                        return Err(Error("storage"));
                    }
                }
                a.recovery = recovery;
            }
        }
        if !bytes.is_empty()
            || attempts.is_empty()
            || attempts.iter().any(|a| !(1..=2).contains(&a.inputs))
        {
            return Err(Error("storage"));
        }
        Ok(Self {
            attempts,
            inventory: None,
        })
    }

    fn seal(&self, store: &WalletStore, network: Network) -> Result<String> {
        let nonce = ChaCha20Poly1305::generate_nonce(&mut OsRng);
        let mut bytes = Zeroizing::new(self.attempts.encode());
        bytes.extend_from_slice(RECOVERY_FORMAT);
        for a in &self.attempts {
            a.recovery.encode_to(&mut *bytes);
        }
        let mut file = nonce.to_vec();
        file.extend(
            local_cipher(store, network.ledger_domain())?
                .encrypt(&nonce, bytes.as_slice())
                .map_err(|_| "storage")?,
        );
        let data = STANDARD.encode(file);
        if data.len() > 2 << 20 {
            return Err(Error("storage"));
        }
        Ok(data)
    }
}
impl Attempt {
    fn included(&self, inv: &Inventory) -> bool {
        inv.transactions.get(&self.id) == Some(&self.nullifiers)
    }

    fn real(&self) -> impl Iterator<Item = &Digest> {
        self.nullifiers[..self.inputs as usize].iter()
    }
}

pub(super) fn canonical(d: &Digest) -> bool {
    d.iter().all(|x| *x < FIELD_MODULUS_U64)
}

pub(super) fn accept_snapshot(s: &mut Session, data: Snapshot) -> Result<Value> {
    if s.payments.inventory.is_some()
        || data.format != FORMAT
        || (data.height as u64, data.hash) != s.target
        || !canonical(&data.root)
        || data.leaves > 1 << 32
    {
        return Err(Error("compact"));
    }
    let keys = s.store.derived_keys()?.ok_or("locked")?;
    let chain = s.authority.context().chain_id();
    let issued = IssuedPrivateSpendAddresses::default();
    let relation = relation::relation_digest()[..48].try_into().unwrap();
    let mut inv = Inventory {
        root: data.root,
        notes: vec![],
        immature: 0,
        maturity: None,
        spent: BTreeSet::new(),
        transactions: BTreeMap::new(),
    };
    for (id, nfs) in data.spends {
        if inv.transactions.insert(id, nfs).is_some()
            || !nfs.iter().all(|nf| canonical(nf) && inv.spent.insert(*nf))
        {
            return Err(Error("compact"));
        }
    }
    let mut positions = BTreeSet::new();
    let mut commitments = BTreeSet::new();
    for item in data.matches {
        let height = u64::from(item.height);
        if item.height == 0
            || item.height > data.height
            || item.block == [0; 32]
            || (item.height == data.height && item.block != data.hash)
            || !canonical(&item.commitment)
            || !commitments.insert(item.commitment)
        {
            return Err(Error("compact"));
        }
        let reward = matches!(item.output, Output::Reward(_));
        let opening = match item.output {
            Output::Reward(n) => Note {
                value: n.value,
                asset_id: n.asset_id,
                recipient_key: n.recipient_key,
                authorization_key: n.authorization_key,
                rho: n.rho,
                randomness: n.randomness,
            },
            Output::Transfer { slot, ciphertext } => {
                if slot > 1 {
                    return Err(Error("compact"));
                }
                let recovered = recover_private_spend_note(
                    &keys,
                    &issued,
                    relation,
                    chain,
                    slot,
                    item.commitment,
                    &ciphertext,
                )?
                .ok_or("compact")?;
                if !matches!(recovered.payload.state, NoteState::Ordinary { .. }) {
                    continue;
                }
                let n = &recovered.payload.note;
                Note {
                    value: n.value,
                    asset_id: n.asset_id,
                    recipient_key: n.recipient_key,
                    authorization_key: n.authorization_key,
                    rho: n.rho,
                    randomness: n.randomness,
                }
            }
        };
        if opening.asset_id != 0
            || u128::from(opening.value) > MAX_IN_CIRCUIT_VALUE
            || opening.recipient_key != keys.poseidon2_v8_recipient_words(0)?
            || relation::note_commitment(opening).ok() != Some(item.commitment)
        {
            return Err(Error("compact"));
        }
        let immature =
            reward && !protocol_versioning::coinbase_mature_in_block(height, s.target.0 + 1);
        if immature != item.witness.is_none() {
            return Err(Error("compact"));
        }
        let (position, path) = item.witness.unwrap_or_default();
        let mut view = Poseidon2V8OwnedNoteView {
            opening,
            commitment: item.commitment,
            position: u64::from(position),
            path,
            anchor: data.root,
            diversifier_index: 0,
            nullifier: [0; 7],
            spent: false,
            created_height: height,
            created_block_hash: item.block,
        };
        let (_, legacy) = view.spending_authority(&keys, chain)?;
        if legacy != reward {
            return Err(Error("compact"));
        }
        if immature {
            inv.immature += u128::from(opening.value);
            let at = protocol_versioning::coinbase_maturity_height(height).ok_or("compact")?;
            inv.maturity = Some(inv.maturity.unwrap_or(at).min(at));
            continue;
        }
        if view.position >= data.leaves || !positions.insert(position) {
            return Err(Error("compact"));
        }
        let mut node = item.commitment;
        for (level, sibling) in path.iter().enumerate() {
            if !canonical(sibling) {
                return Err(Error("compact"));
            }
            node = if position >> level & 1 == 0 {
                compress(node, *sibling)
            } else {
                compress(*sibling, node)
            };
        }
        // Internal consistency only. A scan server can still fabricate a root.
        if node != data.root {
            return Err(Error("witness"));
        }
        let nf = relation::real_nullifier(keys.spend.poseidon2_v8_words()?, position, opening)
            .map_err(|_| "compact")?;
        view.nullifier = nf;
        if !inv.spent.contains(&nf) && opening.value > 0 {
            inv.notes.push(view);
        }
    }
    s.payments.inventory = Some(inv);
    balance(s)
}

fn other_pending(s: &Session) -> Result<bool> {
    Ok(
        s.store.private_spend_balance()?.ordinary_reserved.notes != 0
            || s.store
                .private_spend_attempts()?
                .iter()
                .any(|a| a.mined_in.is_none() && !a.inputs_consumed),
    )
}

fn balance(s: &Session) -> Result<Value> {
    let inv = s.payments.inventory.as_ref().ok_or("incomplete")?;
    let mut included = 0;
    let mut pending = vec![];
    let mut reserved = BTreeSet::new();
    for a in &s.payments.attempts {
        if a.included(inv) {
            included += 1;
        } else if !a.recovery.released_at(s.target.0) {
            // A scan alone never releases a reservation.
            reserved.extend(a.real().copied());
            pending.push(a);
        }
    }
    let mut available = 0u128;
    let mut held = 0u128;
    let mut notes = 0;
    for n in &inv.notes {
        if reserved.contains(&n.nullifier) {
            held += u128::from(n.opening.value)
        } else {
            available += u128::from(n.opening.value);
            notes += 1;
        }
    }
    if held + available + inv.immature > 2_100_000_000_000_000 {
        return Err(Error("compact"));
    }
    Ok(
        json!({"height":s.target.0,"available":available.to_string(),"reserved":held.to_string(),
        "notes":notes,"immature":inv.immature.to_string(),"maturity":inv.maturity,"included":included,
        "pending":pending.len(),"attempt":pending.first().map(|a|hex::encode(a.id)),
        "uncertain":pending.iter().filter(|a|!a.acknowledged).count(),"otherPending":other_pending(s)?}),
    )
}

// Called only after a complete Compact scan and a canonical tip check.
// Only an explicit request for the reviewed ID can release a reservation.
// The legacy override is valid exclusively for a missing reference.
pub fn review_pending(s: &mut Session, confirm: Option<String>, dangerous: bool) -> Result<Value> {
    let mut result = balance(s)?;
    let inv = s.payments.inventory.as_ref().ok_or("incomplete")?;
    let older_payment = other_pending(s)?;
    let Some(a) = s
        .payments
        .attempts
        .iter_mut()
        .find(|a| !a.included(inv) && !a.recovery.released_at(s.target.0))
    else {
        return Ok(result);
    };
    if older_payment
        || inv.transactions.contains_key(&a.id)
        || !a
            .real()
            .all(|nf| inv.notes.iter().any(|n| n.nullifier == *nf))
    {
        result["blocked"] = json!(true);
        return Ok(result);
    }
    let last = a.recovery.last_block();
    if let Some(expected) = confirm {
        if expected != hex::encode(a.id)
            || dangerous != a.recovery.anchor.is_none()
            || last.is_some_and(|height| s.target.0 < height)
        {
            return Err(Error("changed"));
        }
        a.recovery.released_from = Some(last.unwrap_or(s.target.0));
        result = balance(s)?;
        result["reclaimed"] = json!(true);
        result["dangerous"] = json!(dangerous);
        result["ledger"] = Value::String(s.payments.seal(&s.store, s.authority.network())?);
    } else if let Some(height) = last {
        result["lastBlock"] = json!(height);
    } else {
        result["unknownExpiry"] = json!(true);
    }
    Ok(result)
}

pub fn pay(s: &mut Session, recipient: &str, amount: &str, fee: &str) -> Result<Value> {
    let b = balance(s)?;
    if b["pending"] != 0 || other_pending(s)? {
        return Err(Error("pending"));
    }
    let inv = s.payments.inventory.as_ref().ok_or("incomplete")?;
    let (amount, fee) = (spend::atoms(amount)?, spend::atoms(fee)?);
    let needed = amount.checked_add(fee).ok_or("amount")?;
    if amount == 0 || s.target.0 == 0 {
        return Err(Error("amount"));
    }
    let dest = ShieldedAddress::decode(recipient).map_err(|_| "address")?;
    if dest.encode()? != recipient {
        return Err(Error("address"));
    }
    let context = s.authority.context();
    s.store.require_launch_context(context)?;
    let reference = SpendReference {
        chain_id: context.chain_id(),
        parent_height: s.target.0,
        parent_hash: s.target.1,
        merkle_root: inv.root,
    };
    let keys = s.store.derived_keys()?.ok_or("locked")?;
    let values: Vec<_> = inv.notes.iter().map(|n| n.opening.value).collect();
    let (a, b, total) = spend::select(&values, needed)?;
    let input = |i: usize| SpendInput::from_owned_note(&inv.notes[i], &keys, context.chain_id());
    let prepared = build::prepare(
        reference,
        fee,
        [
            input(a)?,
            match b {
                Some(i) => input(i)?,
                None => SpendInput::dummy()?,
            },
        ],
        [
            OutputRequest {
                recipient: dest,
                value: amount,
            },
            OutputRequest {
                recipient: s.store.primary_address()?,
                value: total - needed,
            },
        ],
        SpendOperation::Ordinary,
    )?;
    let nfs = prepared.public_statement().nullifiers;
    if nfs[0] != inv.notes[a].nullifier || b.is_some_and(|i| nfs[1] != inv.notes[i].nullifier) {
        return Err(Error("witness"));
    }
    let (id, request) = s.authority.prove(&prepared, s.target.0 + 1)?;
    s.payments.attempts.push(Attempt {
        id,
        nullifiers: nfs,
        inputs: if b.is_some() { 2 } else { 1 },
        acknowledged: false,
        recovery: Recovery {
            anchor: Some(s.target),
            ..Default::default()
        },
    });
    let attempt: [u8; 32] = id[..32].try_into().unwrap();
    s.sent = Some((attempt, id));
    // The worker must commit the encrypted reservation before release.
    Ok(
        json!({"id":format!("0x{}",hex::encode(id)),"attempt":hex::encode(attempt),"request":request,
        "ledger":s.payments.seal(&s.store, s.authority.network())?}),
    )
}

pub fn ack(s: &mut Session, expected: [u8; 48]) -> Result<Value> {
    let a = s.payments.attempts.last_mut().ok_or("invalid")?;
    if a.id != expected || a.acknowledged {
        return Err(Error("invalid"));
    }
    a.acknowledged = true;
    let mut result = balance(s)?;
    result["ledger"] = Value::String(s.payments.seal(&s.store, s.authority.network())?);
    Ok(result)
}
