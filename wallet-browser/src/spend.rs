use super::{Error, Result};
pub(super) fn atoms(s: &str) -> Result<u64> {
    let n = s.parse::<u64>().map_err(|_| "amount")?;
    if n.to_string() != s || n > 2_100_000_000_000_000 {
        return Err(Error("amount"));
    }
    Ok(n)
}

// The common circuit has exactly two slots. Prefer the smallest sufficient
// single note, then the smallest pair. No implicit multi-transaction sends.
pub(super) fn select(values: &[u64], needed: u64) -> Result<(usize, Option<usize>, u64)> {
    let mut order: Vec<_> = (0..values.len()).collect();
    order.sort_by_key(|&i| values[i]);
    if let Some(&i) = order.iter().find(|&&i| values[i] >= needed) {
        return Ok((i, None, values[i]));
    }
    let mut best = None;
    let mut right = order.len().saturating_sub(1);
    for left in 0..order.len() {
        while left < right {
            let (a, b) = (order[left], order[right]);
            let total = values[a].checked_add(values[b]).ok_or("amount")?;
            if total < needed {
                break;
            }
            if best.is_none_or(|(_, _, v)| total < v) {
                best = Some((a, Some(b), total));
            }
            right -= 1;
        }
    }
    best.ok_or(Error("fragmented"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn amount_and_coin_selection() {
        for invalid in ["+12", "-1", "05", "", "3.5", "2100000000000001"] {
            assert!(atoms(invalid).is_err());
        }
        assert_eq!(select(&[12, 9, 3, 7], 8).unwrap(), (1, None, 9));
        assert_eq!(select(&[6, 4, 5, 3], 9).unwrap().2, 9);
        assert_eq!(select(&[5, 5], 10).unwrap(), (0, Some(1), 10));
        assert!(select(&[3, 3, 3], 8).is_err());
        assert!(select(&[], 1).is_err());
    }
}
