use crate::model::hash;
use std::collections::BTreeMap;

pub type Postings = BTreeMap<String, Vec<(String, u32)>>;
pub fn bucket(key: &str) -> String {
    hash(key.as_bytes())[..2].to_owned()
}
fn put_u32(out: &mut Vec<u8>, mut value: u32) {
    while value >= 128 {
        out.push((value as u8 & 127) | 128);
        value >>= 7;
    }
    out.push(value as u8);
}
fn put_string(out: &mut Vec<u8>, value: &str) {
    put_u32(out, value.len() as u32);
    out.extend(value.as_bytes());
}
pub fn encode_postings(values: &Postings) -> Vec<u8> {
    let mut out = b"GSP2".to_vec();
    put_u32(&mut out, values.len() as u32);
    for (term, postings) in values {
        put_string(&mut out, term);
        put_u32(&mut out, postings.len() as u32);
        for (id, count) in postings {
            put_string(&mut out, id);
            put_u32(&mut out, *count);
        }
    }
    out
}
pub fn decode_postings(bytes: &[u8]) -> Result<Postings, String> {
    struct Reader<'a> {
        bytes: &'a [u8],
        pos: usize,
    }
    impl Reader<'_> {
        fn number(&mut self) -> Result<u32, String> {
            let mut value = 0u32;
            for shift in (0..35).step_by(7) {
                let byte = *self.bytes.get(self.pos).ok_or("Truncated postings")?;
                self.pos += 1;
                if shift == 28 && byte > 15 {
                    return Err("Overflowing postings integer".into());
                }
                value |= ((byte & 127) as u32) << shift;
                if byte & 128 == 0 {
                    return Ok(value);
                }
            }
            Err("Invalid postings integer".into())
        }
        fn string(&mut self) -> Result<String, String> {
            let count = self.number()? as usize;
            let value = self
                .bytes
                .get(self.pos..self.pos.checked_add(count).ok_or("Invalid length")?)
                .ok_or("Truncated posting string")?;
            self.pos += count;
            String::from_utf8(value.to_vec()).map_err(|_| "Invalid posting UTF-8".into())
        }
    }
    if !bytes.starts_with(b"GSP2") {
        return Err("Unsupported postings format".into());
    }
    let mut input = Reader { bytes, pos: 4 };
    let count = input.number()? as usize;
    if count > bytes.len() {
        return Err("Invalid posting count".into());
    }
    let mut result = BTreeMap::new();
    for _ in 0..count {
        let term = input.string()?;
        let count = input.number()? as usize;
        if count > bytes.len() {
            return Err("Invalid posting list".into());
        }
        let mut postings = Vec::new();
        for _ in 0..count {
            postings.push((input.string()?, input.number()?));
        }
        result.insert(term, postings);
    }
    if input.pos != bytes.len() {
        return Err("Trailing posting bytes".into());
    }
    Ok(result)
}
/// Identifier-aware terms retain full names and camel/snake components.
pub fn terms(text: &str) -> Vec<String> {
    let mut result = Vec::new();
    for word in text.split(|c: char| !c.is_alphanumeric() && c != '_') {
        if word.is_empty() {
            continue;
        }
        let full = word.to_lowercase();
        result.push(full.clone());
        let chars: Vec<char> = word.chars().collect();
        let mut part = String::new();
        let mut pieces = Vec::new();
        for (index, &c) in chars.iter().enumerate() {
            let boundary = c == '_'
                || (c.is_uppercase()
                    && index > 0
                    && (chars[index - 1].is_lowercase()
                        || chars.get(index + 1).is_some_and(|next| next.is_lowercase())));
            if boundary && !part.is_empty() {
                pieces.push(part.to_lowercase());
                part.clear();
            }
            if c != '_' {
                part.push(c);
            }
        }
        if !part.is_empty() {
            pieces.push(part.to_lowercase());
        }
        if pieces.len() > 1 {
            result.extend(pieces);
        }
    }
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip_and_corruption() {
        let input = BTreeMap::from([("token".into(), vec![("id".into(), 130)])]);
        assert_eq!(decode_postings(&encode_postings(&input)).unwrap(), input);
        for bytes in [b"bad".as_slice(), b"GSP2\xff\xff\xff\xff\xff".as_slice()] {
            assert!(decode_postings(bytes).is_err());
        }
        assert_eq!(
            terms("verifyHTTPToken"),
            vec!["verifyhttptoken", "verify", "http", "token"]
        );
    }
}
