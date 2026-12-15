use serde_json::Value;
use std::io::{self, Read, Write};

pub const CHUNK: usize = 256 * 1024;
pub fn id(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
        .ok_or_else(|| "协议标识无效".into())
}
pub fn receive(input: &mut impl Read) -> Result<(Value, Vec<u8>), String> {
    let mut prefix = [0; 8];
    input.read_exact(&mut prefix).map_err(|e| e.to_string())?;
    let header = u32::from_be_bytes(prefix[..4].try_into().unwrap()) as usize;
    let size = u32::from_be_bytes(prefix[4..].try_into().unwrap()) as usize;
    if header == 0 || header > 65536 || size > CHUNK {
        return Err("帧长度无效".into());
    }
    let mut metadata = vec![0; header];
    input.read_exact(&mut metadata).map_err(|e| e.to_string())?;
    let meta: Value = serde_json::from_slice(&metadata).map_err(|e| e.to_string())?;
    let kind = id(&meta["type"])?;
    if size > 0 && !matches!(kind, "CHUNK" | "HOST_ICON") {
        return Err("帧类型无效".into());
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes).map_err(|e| e.to_string())?;
    Ok((meta, bytes))
}
pub fn write(output: &mut impl Write, meta: &Value, data: &[u8]) -> io::Result<()> {
    let header = serde_json::to_vec(meta)?;
    if header.len() > 65536 || data.len() > CHUNK {
        return Err(io::ErrorKind::InvalidData.into());
    }
    output.write_all(&(header.len() as u32).to_be_bytes())?;
    output.write_all(&(data.len() as u32).to_be_bytes())?;
    output.write_all(&header)?;
    output.write_all(data)?;
    output.flush()
}
