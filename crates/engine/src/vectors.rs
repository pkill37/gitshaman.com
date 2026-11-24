#[cfg(feature = "native")]
use crate::model::hash;
use std::collections::BTreeMap;
fn integer(bytes: &[u8], at: usize) -> Result<usize, String> {
    Ok(u32::from_le_bytes(
        bytes
            .get(at..at + 4)
            .ok_or("Truncated vector header")?
            .try_into()
            .unwrap(),
    ) as usize)
}
fn float(bytes: &[u8], at: usize) -> Result<f32, String> {
    Ok(f32::from_le_bytes(
        bytes
            .get(at..at + 4)
            .ok_or("Truncated vector value")?
            .try_into()
            .unwrap(),
    ))
}
fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}
/// SQ8 cosine scoring; IVF narrows candidates only above 50k rows.
pub fn search(bytes: &[u8], query: &[f32], probes: usize) -> Result<BTreeMap<String, f64>, String> {
    if !bytes.starts_with(b"GSV2") {
        return Err("Unsupported vector format".into());
    }
    let dimension = integer(bytes, 4)?;
    let count = integer(bytes, 8)?;
    let clusters = integer(bytes, 12)?;
    if dimension == 0
        || dimension > 65536
        || dimension != query.len()
        || query.iter().any(|value| !value.is_finite())
    {
        return Err("Invalid query vector dimensions".into());
    }
    let norm = dot(query, query).sqrt();
    if !norm.is_finite() || norm == 0.0 {
        return Err("Invalid query vector norm".into());
    }
    let query: Vec<_> = query.iter().map(|value| value / norm).collect();
    let stride = 44 + dimension;
    let start = 16usize
        .checked_add(
            clusters
                .checked_mul(dimension)
                .and_then(|value| value.checked_mul(4))
                .ok_or("Vector size overflow")?,
        )
        .ok_or("Vector size overflow")?;
    if start.checked_add(count.checked_mul(stride).ok_or("Vector size overflow")?)
        != Some(bytes.len())
    {
        return Err("Truncated vector matrix".into());
    }
    let mut selected = Vec::new();
    for cluster in 0..clusters {
        let center = (0..dimension)
            .map(|index| float(bytes, 16 + (cluster * dimension + index) * 4))
            .collect::<Result<Vec<_>, _>>()?;
        selected.push((cluster, dot(&query, &center)));
    }
    selected.sort_by(|a, b| b.1.total_cmp(&a.1));
    selected.truncate(probes.max(1));
    let selected: Vec<_> = selected.into_iter().map(|value| value.0).collect();
    let mut top = Vec::<(String, f64)>::new();
    for row in 0..count {
        let offset = start + row * stride;
        let cluster = integer(bytes, offset + 32)?;
        if clusters > 0 && !selected.contains(&cluster) {
            continue;
        }
        let scale = float(bytes, offset + 36)?;
        let norm = float(bytes, offset + 40)?;
        if !scale.is_finite() || !norm.is_finite() || norm <= 0.0 {
            return Err("Invalid quantized vector".into());
        }
        let score = query
            .iter()
            .enumerate()
            .map(|(index, value)| value * (bytes[offset + 44 + index] as i8) as f32 * scale)
            .sum::<f32>()
            / norm;
        if !score.is_finite() {
            continue;
        }
        let id = bytes[offset..offset + 32]
            .iter()
            .map(|value| format!("{value:02x}"))
            .collect();
        top.push((id, score as f64));
        if top.len() > 128 {
            top.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
            top.truncate(64);
        }
    }
    top.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    top.truncate(30);
    Ok(top.into_iter().collect())
}
#[cfg(feature = "native")]
pub fn build(
    input: &std::path::Path,
    output: &std::path::Path,
    dimension: usize,
    count: usize,
) -> Result<serde_json::Value, String> {
    use std::{fs, io::Write};
    if dimension == 0 || dimension > 65536 || count == 0 {
        return Err("Invalid vector matrix dimensions".into());
    }
    let file = fs::File::open(input).map_err(|error| error.to_string())?;
    let bytes = unsafe { memmap2::Mmap::map(&file) }.map_err(|error| error.to_string())?;
    let stride = 32 + 4 * dimension;
    if count.checked_mul(stride) != Some(bytes.len()) {
        return Err("Invalid float matrix size".into());
    }
    let read = |row: usize| -> Result<Vec<f32>, String> {
        (0..dimension)
            .map(|index| float(&bytes, row * stride + 32 + 4 * index))
            .collect()
    };
    let clusters = if count > 50000 { 256 } else { 0 };
    let mut centers = Vec::<Vec<f32>>::new();
    for cluster in 0..clusters {
        centers.push(read(cluster * count / clusters)?);
    }
    // A deterministic bounded training sample makes builds reproducible without holding the matrix in RAM.
    for _ in 0..2 {
        if clusters == 0 {
            break;
        }
        let mut sums = vec![vec![0f32; dimension]; clusters];
        let mut sizes = vec![0usize; clusters];
        let samples = count.min(2048);
        for sample in 0..samples {
            let row = read(sample * count / samples)?;
            let cluster = (0..clusters)
                .max_by(|a, b| dot(&row, &centers[*a]).total_cmp(&dot(&row, &centers[*b])))
                .unwrap();
            sizes[cluster] += 1;
            for (index, value) in row.iter().enumerate() {
                sums[cluster][index] += value;
            }
        }
        for cluster in 0..clusters {
            if sizes[cluster] > 0 {
                let norm = dot(&sums[cluster], &sums[cluster]).sqrt();
                if norm > 0.0 {
                    centers[cluster] = sums[cluster].iter().map(|value| value / norm).collect();
                }
            }
        }
    }
    let mut out = fs::File::create(output).map_err(|error| error.to_string())?;
    out.write_all(b"GSV2").map_err(|error| error.to_string())?;
    for value in [dimension, count, clusters] {
        out.write_all(&(value as u32).to_le_bytes())
            .map_err(|error| error.to_string())?;
    }
    for center in &centers {
        for value in center {
            out.write_all(&value.to_le_bytes())
                .map_err(|error| error.to_string())?;
        }
    }
    for row in 0..count {
        let values = read(row)?;
        if values.iter().any(|value| !value.is_finite()) {
            return Err("Non-finite vector".into());
        }
        let norm = dot(&values, &values).sqrt();
        if !norm.is_finite() || norm <= 0.0 {
            return Err("Zero vector".into());
        }
        let cluster = if clusters == 0 {
            0
        } else {
            (0..clusters)
                .max_by(|a, b| dot(&values, &centers[*a]).total_cmp(&dot(&values, &centers[*b])))
                .unwrap()
        };
        let scale = values.iter().map(|value| value.abs()).fold(0f32, f32::max) / 127.0;
        let quantized: Vec<_> = values
            .iter()
            .map(|value| (value / scale).round().clamp(-127.0, 127.0) as i8 as u8)
            .collect();
        let qnorm = quantized
            .iter()
            .map(|value| ((*value as i8) as f32 * scale).powi(2))
            .sum::<f32>()
            .sqrt();
        out.write_all(&bytes[row * stride..row * stride + 32])
            .and_then(|_| out.write_all(&(cluster as u32).to_le_bytes()))
            .and_then(|_| out.write_all(&scale.to_le_bytes()))
            .and_then(|_| out.write_all(&qnorm.to_le_bytes()))
            .and_then(|_| out.write_all(&quantized))
            .map_err(|error| error.to_string())?;
    }
    out.sync_all().map_err(|error| error.to_string())?;
    let file = fs::File::open(output).map_err(|error| error.to_string())?;
    let result = unsafe { memmap2::Mmap::map(&file) }.map_err(|error| error.to_string())?;
    Ok(
        serde_json::json!({"hash":hash(&result),"bytes":result.len(),"dimension":dimension,"count":count,"clusters":clusters}),
    )
}
