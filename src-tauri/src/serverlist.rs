// Server list in the game ("Multiplayer"): the launcher puts the Vyrii server first,
// so the player doesn't have to type the address. Servers added by the player stay.
//
// servers.dat is uncompressed NBT:
//   { "servers": [ { "name": "...", "ip": "...", (icon, acceptTextures…) }, ... ] }

use std::path::Path;

use crate::errors::{LErr, LResult};

// ── Minimal NBT (reading and writing all types, so others' data is not lost) ─

#[derive(Clone, Debug)]
enum Tag {
    Byte(i8),
    Short(i16),
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    ByteArray(Vec<u8>),
    Str(String),
    List(u8, Vec<Tag>),
    Compound(Vec<(String, Tag)>),
    IntArray(Vec<i32>),
    LongArray(Vec<i64>),
}

impl Tag {
    fn id(&self) -> u8 {
        match self {
            Tag::Byte(_) => 1,
            Tag::Short(_) => 2,
            Tag::Int(_) => 3,
            Tag::Long(_) => 4,
            Tag::Float(_) => 5,
            Tag::Double(_) => 6,
            Tag::ByteArray(_) => 7,
            Tag::Str(_) => 8,
            Tag::List(..) => 9,
            Tag::Compound(_) => 10,
            Tag::IntArray(_) => 11,
            Tag::LongArray(_) => 12,
        }
    }
}

fn get<'a>(c: &'a [(String, Tag)], key: &str) -> Option<&'a Tag> {
    c.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

fn put(c: &mut Vec<(String, Tag)>, key: &str, v: Tag) {
    if let Some(slot) = c.iter_mut().find(|(k, _)| k == key) {
        slot.1 = v;
    } else {
        c.push((key.to_string(), v));
    }
}

/// String in Java's "modified UTF-8"
fn decode_mutf8(b: &[u8]) -> String {
    let mut units: Vec<u16> = Vec::new();
    let mut i = 0;
    let at = |i: usize| b.get(i).copied().unwrap_or(0) as u16;
    while i < b.len() {
        let a = b[i] as u16;
        i += 1;
        if a < 0x80 {
            units.push(a);
        } else if a & 0xe0 == 0xc0 {
            units.push(((a & 0x1f) << 6) | (at(i) & 0x3f));
            i += 1;
        } else {
            units.push(((a & 0x0f) << 12) | ((at(i) & 0x3f) << 6) | (at(i + 1) & 0x3f));
            i += 2;
        }
    }
    String::from_utf16_lossy(&units)
}

fn encode_mutf8(s: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for c in s.encode_utf16() {
        if (1..0x80).contains(&c) {
            out.push(c as u8);
        } else if c < 0x800 {
            out.push(0xc0 | (c >> 6) as u8);
            out.push(0x80 | (c & 0x3f) as u8);
        } else {
            out.push(0xe0 | (c >> 12) as u8);
            out.push(0x80 | ((c >> 6) & 0x3f) as u8);
            out.push(0x80 | (c & 0x3f) as u8);
        }
    }
    out
}

struct Reader<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> LResult<&'a [u8]> {
        if self.p + n > self.b.len() {
            return Err(LErr::from("servers.dat: unexpected end"));
        }
        let s = &self.b[self.p..self.p + n];
        self.p += n;
        Ok(s)
    }
    fn u8(&mut self) -> LResult<u8> {
        Ok(self.take(1)?[0])
    }
    fn arr<const N: usize>(&mut self) -> LResult<[u8; N]> {
        let mut a = [0u8; N];
        a.copy_from_slice(self.take(N)?);
        Ok(a)
    }
    fn i32(&mut self) -> LResult<i32> {
        Ok(i32::from_be_bytes(self.arr()?))
    }
    fn i64(&mut self) -> LResult<i64> {
        Ok(i64::from_be_bytes(self.arr()?))
    }
    fn str(&mut self) -> LResult<String> {
        let n = u16::from_be_bytes(self.arr()?) as usize;
        Ok(decode_mutf8(self.take(n)?))
    }
    fn len(&mut self) -> LResult<usize> {
        Ok(self.i32()?.max(0) as usize)
    }
    fn payload(&mut self, t: u8) -> LResult<Tag> {
        Ok(match t {
            1 => Tag::Byte(self.u8()? as i8),
            2 => Tag::Short(i16::from_be_bytes(self.arr()?)),
            3 => Tag::Int(self.i32()?),
            4 => Tag::Long(self.i64()?),
            5 => Tag::Float(f32::from_be_bytes(self.arr()?)),
            6 => Tag::Double(f64::from_be_bytes(self.arr()?)),
            7 => {
                let n = self.len()?;
                Tag::ByteArray(self.take(n)?.to_vec())
            }
            8 => Tag::Str(self.str()?),
            9 => {
                let item = self.u8()?;
                let n = self.len()?;
                let mut v = Vec::new();
                for _ in 0..n {
                    v.push(self.payload(item)?);
                }
                Tag::List(item, v)
            }
            10 => {
                let mut v = Vec::new();
                loop {
                    let ct = self.u8()?;
                    if ct == 0 {
                        break;
                    }
                    let name = self.str()?;
                    v.push((name, self.payload(ct)?));
                }
                Tag::Compound(v)
            }
            11 => {
                let n = self.len()?;
                let mut v = Vec::new();
                for _ in 0..n {
                    v.push(self.i32()?);
                }
                Tag::IntArray(v)
            }
            12 => {
                let n = self.len()?;
                let mut v = Vec::new();
                for _ in 0..n {
                    v.push(self.i64()?);
                }
                Tag::LongArray(v)
            }
            other => return Err(LErr::from(format!("unknown NBT tag {other}"))),
        })
    }
}

fn write_str(s: &str, out: &mut Vec<u8>) {
    let e = encode_mutf8(s);
    out.extend_from_slice(&(e.len() as u16).to_be_bytes());
    out.extend_from_slice(&e);
}

fn write_payload(tag: &Tag, out: &mut Vec<u8>) {
    match tag {
        Tag::Byte(v) => out.push(*v as u8),
        Tag::Short(v) => out.extend_from_slice(&v.to_be_bytes()),
        Tag::Int(v) => out.extend_from_slice(&v.to_be_bytes()),
        Tag::Long(v) => out.extend_from_slice(&v.to_be_bytes()),
        Tag::Float(v) => out.extend_from_slice(&v.to_be_bytes()),
        Tag::Double(v) => out.extend_from_slice(&v.to_be_bytes()),
        Tag::ByteArray(v) => {
            out.extend_from_slice(&(v.len() as i32).to_be_bytes());
            out.extend_from_slice(v);
        }
        Tag::Str(s) => write_str(s, out),
        Tag::List(item, v) => {
            out.push(if v.is_empty() { 0 } else { *item });
            out.extend_from_slice(&(v.len() as i32).to_be_bytes());
            for x in v {
                write_payload(x, out);
            }
        }
        Tag::Compound(v) => {
            for (name, child) in v {
                out.push(child.id());
                write_str(name, out);
                write_payload(child, out);
            }
            out.push(0);
        }
        Tag::IntArray(v) => {
            out.extend_from_slice(&(v.len() as i32).to_be_bytes());
            for x in v {
                out.extend_from_slice(&x.to_be_bytes());
            }
        }
        Tag::LongArray(v) => {
            out.extend_from_slice(&(v.len() as i32).to_be_bytes());
            for x in v {
                out.extend_from_slice(&x.to_be_bytes());
            }
        }
    }
}

fn read_nbt(buf: &[u8]) -> LResult<(String, Vec<(String, Tag)>)> {
    let mut r = Reader { b: buf, p: 0 };
    if r.u8()? != 10 {
        return Err(LErr::from("servers.dat: not an NBT compound"));
    }
    let name = r.str()?;
    match r.payload(10)? {
        Tag::Compound(c) => Ok((name, c)),
        _ => Err(LErr::from("servers.dat: bad root")),
    }
}

fn write_nbt(name: &str, root: Vec<(String, Tag)>) -> Vec<u8> {
    let mut out = vec![10u8];
    write_str(name, &mut out);
    write_payload(&Tag::Compound(root), &mut out);
    out
}

// ── Server list ─────────────────────────────────────────────────────────────

const STATE_FILE: &str = ".vyrii-serverlist.json";

fn norm(ip: &str) -> String {
    let s = ip.trim().to_lowercase();
    s.strip_suffix(":25565").map(String::from).unwrap_or(s)
}

/// Add (or update) our server first in the game's server list.
/// The entry the launcher added before (even with an old address) is replaced, not duplicated.
pub fn ensure_server_listed(game_dir: &Path, name: &str, address: &str) -> LResult<()> {
    let address = address.trim();
    if address.is_empty() {
        return Ok(());
    }
    let file = game_dir.join("servers.dat");
    let state_file = game_dir.join(STATE_FILE);

    let (root_name, mut root) = std::fs::read(&file).ok().and_then(|b| read_nbt(&b).ok()).unwrap_or_default();
    let prev_ip: Option<String> = std::fs::read_to_string(&state_file)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("ip").and_then(|x| x.as_str()).map(String::from));

    let servers: Vec<Tag> = match get(&root, "servers") {
        Some(Tag::List(10, v)) => v.clone(),
        _ => vec![],
    };
    let mut ours = vec![norm(address)];
    if let Some(p) = &prev_ip {
        ours.push(norm(p));
    }
    let is_ours = |s: &Tag| match s {
        Tag::Compound(c) => matches!(get(c, "ip"), Some(Tag::Str(ip)) if ours.contains(&norm(ip))),
        _ => false,
    };
    let str_of = |c: &[(String, Tag)], k: &str| match get(c, k) {
        Some(Tag::Str(s)) => Some(s.clone()),
        _ => None,
    };

    // Keep the icon and settings of our old entry, if there was one
    let mut entry: Vec<(String, Tag)> = match servers.iter().find(|s| is_ours(s)) {
        Some(Tag::Compound(c)) => c.clone(),
        _ => vec![],
    };
    put(&mut entry, "name", Tag::Str(name.to_string()));
    put(&mut entry, "ip", Tag::Str(address.to_string()));

    let unchanged = match servers.first() {
        Some(first @ Tag::Compound(c)) => {
            is_ours(first)
                && servers.iter().filter(|s| is_ours(s)).count() == 1
                && str_of(c, "name").as_deref() == Some(name)
                && str_of(c, "ip").as_deref() == Some(address)
        }
        _ => false,
    };
    if !unchanged {
        let mut list = vec![Tag::Compound(entry)];
        list.extend(servers.iter().filter(|s| !is_ours(s)).cloned());
        put(&mut root, "servers", Tag::List(10, list));
        std::fs::create_dir_all(game_dir)?;
        let tmp = game_dir.join("servers.dat.tmp");
        std::fs::write(&tmp, write_nbt(&root_name, root))?;
        std::fs::rename(&tmp, &file)?;
    }
    if prev_ip.as_deref() != Some(address) {
        std::fs::write(&state_file, serde_json::json!({ "ip": address }).to_string())?;
    }
    Ok(())
}
