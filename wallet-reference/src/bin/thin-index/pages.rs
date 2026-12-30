//! Private pipe commands for the service's authenticated public index pages.
//! Only append-derived state crosses this boundary. A page starts immediately
//! after a 64-block boundary and can be extended after a partial-page restore.
use super::*;
use codec::{DecodeWithMemLimit, DecodeWithMemTracking};

const BLOCKS: u32 = 64;
const MAX_PAGE: usize = 16 << 20;
type Spend = ([u8; 48], [Digest; 2]);

#[derive(Default)]
pub(super) struct Cursor {
    outputs: usize,
    spends: usize,
    leaves: usize,
    pub(super) inserted: Vec<u32>,
}

#[derive(codec::Decode, DecodeWithMemTracking)]
struct Page {
    height: u32,
    hash: [u8; 32],
    outputs: Vec<Entry>,
    spends: Vec<Spend>,
    inserted: Vec<u32>,
    tails: [Vec<Digest>; 33],
}

impl Index {
    pub(super) fn begin_page(&mut self) {
        if self.height % BLOCKS == 0 {
            self.page = Cursor {
                outputs: self.outputs.len(),
                spends: self.spends.len(),
                leaves: self.levels[0].len(),
                inserted: Vec::new(),
            };
        }
    }

    pub(super) fn checkpoint(&self) -> Result<String> {
        // Only the right edge and new siblings can have changed. Borrow
        // the tails so saving a page never copies the whole tree.
        let tails: [&[Digest]; 33] =
            std::array::from_fn(|i| &self.levels[i][((self.page.leaves as u64) >> i) as usize..]);
        let fields = (
            self.height,
            self.hash,
            &self.outputs[self.page.outputs..],
            &self.spends[self.page.spends..],
            &self.page.inserted,
            tails,
        );
        if fields.encoded_size() > MAX_PAGE {
            return Err(());
        }
        Ok(STANDARD.encode(fields.encode()))
    }

    pub(super) fn restore(
        &mut self,
        height: u32,
        hash: [u8; 32],
        data: Option<String>,
        project: bool,
    ) -> Result<()> {
        if self.height % BLOCKS != 0
            || height <= self.height
            || height - self.height > BLOCKS
            || hash == [0; 32]
        {
            return Err(());
        }
        // The Compact records live in the HTTP adapter. That worker only
        // needs its append cursor. Thin always requires the complete page.
        if project {
            if data.is_some() {
                return Err(());
            }
        } else {
            let data = data.ok_or(())?;
            if data.len() > MAX_PAGE.div_ceil(3) * 4 {
                return Err(());
            }
            let raw = STANDARD.decode(data).map_err(|_| ())?;
            let mut bytes = raw.as_slice();
            let page = Page::decode_with_mem_limit(&mut bytes, 3 * MAX_PAGE).map_err(|_| ())?;
            if !bytes.is_empty() || page.height != height || page.hash != hash {
                return Err(());
            }
            self.load_page(page)?;
        }
        self.height = height;
        self.hash = hash;
        Ok(())
    }

    fn load_page(&mut self, page: Page) -> Result<()> {
        self.begin_page();
        let mut height = self.height + 1;
        for entry in page.outputs {
            if entry.height < height || entry.height > page.height {
                return Err(());
            }
            height = entry.height;
            if matches!(entry.output, Output::Reward(_)) {
                self.rewards.push_back(self.outputs.len());
            }
            self.outputs.push(entry);
        }
        self.spends.extend(page.spends);
        let n = self
            .page
            .leaves
            .checked_add(page.inserted.len())
            .ok_or(())?;
        for (level, tail) in page.tails.into_iter().enumerate() {
            let start = ((self.page.leaves as u64) >> level) as usize;
            if start + tail.len() != (n as u64).div_ceil(1u64 << level) as usize {
                return Err(());
            }
            self.levels[level].truncate(start);
            self.levels[level].extend(tail);
        }
        // A newly mature reward can point back into an earlier page. Replay
        // just the insert order, reusing every precomputed node and witness.
        for (offset, &index) in page.inserted.iter().enumerate() {
            let i = index as usize;
            let entry = self.outputs.get_mut(i).ok_or(())?;
            let pos = self.page.leaves + offset;
            if entry.position.is_some() || self.levels[0][pos] != entry.commitment {
                return Err(());
            }
            if matches!(entry.output, Output::Reward(_)) && self.rewards.pop_front() != Some(i) {
                return Err(());
            }
            entry.position = Some(pos.try_into().map_err(|_| ())?);
        }
        self.page.inserted = page.inserted;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_extension_preserves_maturity_queue_tree_and_paths() {
        // Reuse a captured action with synthetic block hashes to exercise
        // delayed maturity and partial-page replacement across boundaries.
        let rows: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/wallet-blocks.json"
        ))
        .unwrap();
        let chunk = &rows[0]["chunk"];
        let body = STANDARD.encode(hex::decode(&chunk["chunk"].as_str().unwrap()[2..]).unwrap());
        let mut cold = Index::new();
        let mut warm = Index::new();
        let mut pages = vec![];
        for height in 1..=193 {
            for index in [&mut cold, &mut warm] {
                let cmd = Command::Append {
                    height,
                    hash: format!("0x{height:064x}"),
                    parent: format!("0x{}", hex::encode(index.hash)),
                    root: chunk["extrinsics_root"].as_str().unwrap().into(),
                    count: chunk["tx_count"].as_u64().unwrap() as u32,
                    digest: chunk["action_body_hash"].as_str().unwrap().into(),
                    body: body.clone(),
                };
                index.apply(cmd, false).unwrap();
                // Include synthetic transfer entries before the first reward
                // matures. A page can contain both ready and pending outputs.
                if matches!(height, 5 | 97) {
                    let pair = [[height as u64; 7], [height as u64 + 1; 7]];
                    index.spends.push(([height as u8; 48], pair));
                    for (slot, commitment) in pair.into_iter().enumerate() {
                        index.outputs.push(Entry {
                            height,
                            block: index.hash,
                            commitment,
                            output: Output::Transfer {
                                slot: slot as u8,
                                ciphertext: vec![42; 512],
                            },
                            position: None,
                        });
                        index.insert(index.outputs.len() - 1).unwrap();
                    }
                }
            }
            if matches!(height, 64 | 119 | 120 | 128 | 129 | 192 | 193) {
                pages.truncate(((height - 1) / BLOCKS) as usize);
                pages.push((height, warm.hash, warm.checkpoint().unwrap()));
                warm = Index::new();
                for (h, hash, data) in &pages {
                    warm.restore(*h, *hash, Some(data.clone()), false).unwrap();
                }
                assert_eq!(warm.checkpoint(), cold.checkpoint());
                assert_eq!(warm.outputs.encode(), cold.outputs.encode());
                assert_eq!(warm.levels, cold.levels);
                assert_eq!(warm.spends, cold.spends);
                assert_eq!(warm.rewards, cold.rewards);
                for (a, b) in warm.outputs.iter().zip(&cold.outputs) {
                    assert_eq!(a.position, b.position);
                    if let Some(pos) = b.position {
                        assert_eq!(warm.witness(pos), cold.witness(pos));
                    }
                }
            }
        }
        assert!(warm.outputs[0].position.is_some());
        assert!(!warm.rewards.is_empty());
    }
}
