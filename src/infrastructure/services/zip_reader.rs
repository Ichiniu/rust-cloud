//! ZIP input for the extraction worker. Keep a single bounded range in memory
//! so seeking to the central directory never requires spooling a multi-GB ZIP.
use std::collections::HashSet;
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};

use bytes::Bytes;
use futures::Stream;
use zip::{CompressionMethod, ZipArchive};

use crate::common::errors::{DomainError, Result};
use crate::domain::services::path_service::{normalize_storage_name, validate_storage_name};

const WINDOW: u64 = 8 * 1024 * 1024;
// Header checks seek to every member. Avoid fetching 8 MiB for a 30-byte
// header, even when the ZIP directory lists files out of order.
const HEADER_WINDOW: u64 = 64 * 1024;
const MAX_ENTRIES: usize = 10_000;
const MAX_DEPTH: usize = 32;

pub(crate) struct RangeReader<'a, F> {
    fetch: F,
    size: u64,
    pos: u64,
    start: u64,
    data: Vec<u8>,
    scanning: &'a AtomicBool,
    metadata_budget: usize,
}

impl<'a, F> RangeReader<'a, F> {
    pub(crate) fn new(size: u64, scanning: &'a AtomicBool, fetch: F) -> Self {
        Self {
            fetch,
            size,
            pos: 0,
            start: 0,
            data: Vec::new(),
            scanning,
            metadata_budget: 16 * 1024 * 1024,
        }
    }
}

impl<F> Seek for RangeReader<'_, F> {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        self.pos = match from {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(n) => self.pos.checked_add_signed(n),
            SeekFrom::End(n) => self.size.checked_add_signed(n),
        }
        .ok_or_else(|| io::Error::other("Invalid ZIP offset"))?;
        Ok(self.pos)
    }
}

impl<F: FnMut(u64, u64) -> io::Result<Vec<u8>>> Read for RangeReader<'_, F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.pos >= self.size {
            return Ok(0);
        }
        let scanning = self.scanning.load(Ordering::Relaxed);
        if self.pos < self.start || self.pos - self.start >= self.data.len() as u64 {
            let window = if scanning { HEADER_WINDOW } else { WINDOW };
            let start = self.pos / window * window;
            let end = start.saturating_add(window).min(self.size);
            let data = (self.fetch)(start, end)?;
            if data.len() as u64 != end - start {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Incomplete ZIP range",
                ));
            }
            self.start = start;
            self.data = data;
        }
        let offset = (self.pos - self.start) as usize;
        let len = buf.len().min(self.data.len() - offset);
        // Bound metadata before ZipArchive::new allocates all its entries.
        if scanning {
            self.metadata_budget = self
                .metadata_budget
                .checked_sub(len)
                .ok_or_else(|| io::Error::other("ZIP directory is too large"))?;
        }
        buf[..len].copy_from_slice(&self.data[offset..offset + len]);
        self.pos += len as u64;
        Ok(len)
    }
}

pub(crate) struct Entry {
    pub index: usize,
    pub path: String,
    pub directory: bool,
    pub size: u64,
    offset: u64,
}

pub(crate) struct Plan {
    pub entries: Vec<Entry>,
    pub total: u64,
}

pub(crate) fn invalid_zip(_: zip::result::ZipError) -> DomainError {
    DomainError::validation_error("Invalid, incomplete or unsupported ZIP archive")
}

pub(crate) fn component(name: &str) -> Result<String> {
    if validate_storage_name(name).is_err()
        || name.len() > 255
        || name.contains(':')
        || name.chars().any(char::is_control)
        || name.trim().is_empty()
        || name.trim() == ".."
        || name.trim() == "."
    {
        return Err(DomainError::validation_error("Unsafe or invalid ZIP name"));
    }
    Ok(normalize_storage_name(name))
}

/// Validate the entire directory before creating anything in the user's drive.
pub(crate) fn plan<R: Read + Seek>(zip: &mut ZipArchive<R>, limit: u64) -> Result<Plan> {
    if zip.is_empty() || zip.len() > MAX_ENTRIES {
        return Err(DomainError::validation_error(
            "Expected 1 to 10000 ZIP entries",
        ));
    }
    let mut files = HashSet::new();
    let mut dirs = HashSet::new();
    let mut names = HashSet::new();
    let mut entries = Vec::with_capacity(zip.len());
    let mut total = 0_u64;
    for index in 0..zip.len() {
        let entry = zip.by_index_data(index).map_err(invalid_zip)?;
        let directory = entry.is_dir();
        let kind = entry.unix_mode().unwrap_or(0) & 0o170000;
        if entry.encrypted()
            || entry.is_symlink()
            || (kind != 0 && kind != if directory { 0o040000 } else { 0o100000 })
            || (directory && entry.size() != 0)
            || !matches!(
                entry.compression(),
                CompressionMethod::Stored | CompressionMethod::Deflated
            )
        {
            return Err(DomainError::validation_error(
                "ZIP contains an encrypted, linked or unsupported entry",
            ));
        }
        let raw = entry.name().map_err(invalid_zip)?;
        let name = raw.strip_suffix('/').unwrap_or(&raw);
        if name.len() > 4096 || name.split('/').count() > MAX_DEPTH {
            return Err(DomainError::validation_error(
                "ZIP path is too long or too deep",
            ));
        }
        let path = name
            .split('/')
            .map(component)
            .collect::<Result<Vec<_>>>()?
            .join("/");
        let conflict = || DomainError::validation_error("ZIP contains conflicting paths");
        if !names.insert(path.clone()) {
            return Err(conflict());
        }
        for (end, _) in path.match_indices('/') {
            if files.contains(&path[..end]) {
                return Err(conflict());
            }
            dirs.insert(path[..end].to_owned());
        }
        if directory {
            dirs.insert(path.clone());
        } else {
            if dirs.contains(&path) {
                return Err(conflict());
            }
            files.insert(path.clone());
        }
        if dirs.len() + files.len() > MAX_ENTRIES {
            return Err(DomainError::validation_error(
                "ZIP expands to more than 10000 items",
            ));
        }
        total = total
            .checked_add(entry.size())
            .filter(|n| *n <= limit)
            .ok_or_else(|| {
                DomainError::validation_error("Expanded ZIP exceeds the upload size limit")
            })?;
        entries.push(Entry {
            index,
            path,
            directory,
            size: entry.size(),
            offset: entry.header_start(),
        });
    }
    // Includes duplicate raw names, overlapping entries, and local headers
    // that disagree with the central directory. Run before the first write.
    zip.validate_header_consistency().map_err(invalid_zip)?;
    entries.sort_unstable_by_key(|e| e.offset);
    Ok(Plan { entries, total })
}

/// Read through EOF so the ZIP decoder checks CRC even for an empty file.
/// Any error reaches the chunk store *before* it can attach a manifest.
pub(crate) fn checked_stream(
    mut input: impl Read + Send,
    expected: u64,
) -> impl Stream<Item = io::Result<Bytes>> + Send {
    async_stream::try_stream! {
        let mut left = expected;
        let mut buf = vec![0; expected.clamp(1, 256 * 1024) as usize];
        loop {
            let n = input.read(&mut buf)?;
            if n == 0 {
                if left != 0 { Err(io::Error::other("Truncated ZIP entry"))?; }
                break;
            }
            left = left.checked_sub(n as u64).ok_or_else(|| io::Error::other("Oversized ZIP entry"))?;
            yield Bytes::copy_from_slice(&buf[..n]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::TryStreamExt;
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;

    fn archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for &(name, data) in entries {
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            if name.ends_with('/') {
                zip.add_directory(name, opts).unwrap();
            } else {
                zip.start_file(name, opts).unwrap();
                zip.write_all(data).unwrap();
            }
        }
        zip.finish().unwrap().into_inner()
    }

    // A failed fetch must not relabel a cached window as bytes from the
    // end of a multi-GB archive, even when the decoder retries that seek.
    #[test]
    fn failed_range_does_not_reuse_stale_bytes() {
        let scanning = AtomicBool::new(true);
        let offset = 80_u64 << 30;
        let mut attempts = 0;
        let mut reader = RangeReader::new(offset + 1, &scanning, |start, end| {
            if start == 0 {
                return Ok(vec![1; (end - start) as usize]);
            }
            assert_eq!(start, offset);
            attempts += 1;
            match attempts {
                1 => Err(io::Error::other("Read failed")),
                2 => Ok(Vec::new()),
                _ => Ok(vec![2]),
            }
        });
        let mut buf = [0];
        reader.read_exact(&mut buf).unwrap();
        assert_eq!(buf, [1]);
        assert_eq!(reader.seek(SeekFrom::End(-1)).unwrap(), offset);
        assert!(reader.read_exact(&mut buf).is_err());
        assert_eq!(
            reader.read_exact(&mut buf).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
        reader.read_exact(&mut buf).unwrap();
        assert_eq!(buf, [2]);
    }

    // A changed local filename must be rejected before any output is created.
    #[test]
    fn rejects_inconsistent_local_header() {
        let mut bytes = archive(&[("safe", b"payload")]);
        let pos = bytes.windows(4).position(|w| w == b"safe").unwrap();
        bytes[pos] = b'x';
        let mut zip = ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert!(plan(&mut zip, 100).is_err());
    }

    // A deflated entry must keep reading ranges even while the asynchronous
    // destination polls its stream on the blocking decoder thread.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn streams_deflate_with_async_range_reads() {
        tokio::task::spawn_blocking(|| {
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            writer.start_file("data", opts).unwrap();
            let payload: Vec<_> = (0..100_000_u32).flat_map(u32::to_le_bytes).collect();
            writer.write_all(&payload).unwrap();
            let bytes = writer.finish().unwrap().into_inner();
            assert!(bytes.len() > HEADER_WINDOW as usize * 2);
            let scanning = AtomicBool::new(true);
            let runtime = tokio::runtime::Handle::current();
            let mut reads = 0;
            let reader = RangeReader::new(bytes.len() as u64, &scanning, |a, b| {
                tokio::task::block_in_place(|| {
                    runtime.block_on(async {
                        tokio::task::yield_now().await;
                        if !scanning.load(Ordering::Relaxed) {
                            reads += 1;
                        }
                        Ok(bytes[a as usize..b as usize].to_vec())
                    })
                })
            });
            let mut zip = ZipArchive::new(reader).unwrap();
            let plan = plan(&mut zip, payload.len() as u64).unwrap();
            scanning.store(false, Ordering::Relaxed);
            let chunks: Vec<Bytes> = runtime.block_on(async {
                checked_stream(zip.by_index(0).unwrap(), plan.total)
                    .try_collect()
                    .await
                    .unwrap()
            });
            assert_eq!(chunks.concat(), payload);
            assert!(reads > 0);
        })
        .await
        .unwrap();
    }

    // Preserve directory structure and empty files while crossing a range boundary.
    #[tokio::test]
    async fn streams_nested_zip_across_windows() {
        let data = vec![37; WINDOW as usize + 19];
        let bytes = archive(&[("photo/a.bin", &data), ("empty/", b""), ("zero", b"")]);
        let scanning = AtomicBool::new(true);
        let reader = RangeReader::new(bytes.len() as u64, &scanning, |a: u64, b: u64| {
            assert!(b - a <= WINDOW);
            Ok(bytes[a as usize..b as usize].to_vec())
        });
        let mut zip = ZipArchive::new(reader).unwrap();
        let plan = plan(&mut zip, data.len() as u64).unwrap();
        scanning.store(false, Ordering::Relaxed);
        assert_eq!(plan.total, data.len() as u64);
        assert_eq!(plan.entries[0].path, "photo/a.bin");
        assert!(plan.entries[1].directory);
        for entry in plan.entries {
            let file = zip.by_index(entry.index).unwrap();
            let chunks: Vec<Bytes> = checked_stream(file, entry.size)
                .try_collect()
                .await
                .unwrap();
            if entry.index == 0 {
                assert_eq!(chunks.concat(), data);
            } else {
                assert!(chunks.is_empty());
            }
        }
    }

    // Invalid paths, file/directory collisions and links must fail before creating the root.
    #[test]
    fn rejects_unsafe_or_conflicting_names_and_limits() {
        for name in ["../x", "/x", "a/../x", "a//x", "C:/x", r"a\b", "a/./b"] {
            let mut zip = ZipArchive::new(Cursor::new(archive(&[(name, b"x")]))).unwrap();
            assert!(plan(&mut zip, 100).is_err(), "{name}");
        }
        let mut zip = ZipArchive::new(Cursor::new(archive(&[("a/b", b"x"), ("a", b"y")]))).unwrap();
        assert!(plan(&mut zip, 100).is_err());
        let mut zip =
            ZipArchive::new(Cursor::new(archive(&[("a", b"123"), ("b", b"456")]))).unwrap();
        assert!(plan(&mut zip, 5).is_err());
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .add_symlink("link", "a", SimpleFileOptions::default())
            .unwrap();
        assert!(plan(&mut ZipArchive::new(writer.finish().unwrap()).unwrap(), 100).is_err());
    }

    // EOF, size and CRC errors must be visible to CAS, never mistaken for a valid short file.
    #[tokio::test]
    async fn refuses_corrupt_or_misdeclared_content() {
        for size in [1, 3] {
            assert!(
                checked_stream(Cursor::new(b"ab"), size)
                    .try_collect::<Vec<_>>()
                    .await
                    .is_err()
            );
        }
        let mut bytes = archive(&[("test", b"original")]);
        let pos = bytes.windows(8).position(|w| w == b"original").unwrap();
        bytes[pos] ^= 1;
        let mut zip = ZipArchive::new(Cursor::new(bytes)).unwrap();
        let file = zip.by_index(0).unwrap();
        assert!(
            checked_stream(file, 8)
                .try_collect::<Vec<_>>()
                .await
                .is_err()
        );
    }
}
