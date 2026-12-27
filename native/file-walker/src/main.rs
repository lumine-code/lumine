//! A single ignore-aware walk for the project index. Each record is one kind
//! byte, the UTF-8 path relative to the project root, and a NUL terminator.
//! Only the producer knows whether it followed a link to get an entry.
use ignore::{overrides::OverrideBuilder, DirEntry, Error, WalkBuilder, WalkState};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{env, fs, process, thread};

// Each walker thread writes whole records under the stdout lock. Do not mix
// partial records across threads or take the lock for each regular file.
#[derive(Default)]
struct Batch(Vec<u8>);

impl Batch {
    fn push(&mut self, kind: u8, path: &Path) {
        let relative = path.strip_prefix(".").unwrap_or(path);
        self.0.push(kind);
        self.0
            .extend_from_slice(relative.to_string_lossy().as_bytes());
        self.0.push(0);
        if self.0.len() >= 32768 {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if !self.0.is_empty() && io::stdout().lock().write_all(&self.0).is_err() {
            process::exit(2);
        }
        self.0.clear();
    }
}

impl Drop for Batch {
    fn drop(&mut self) {
        self.flush();
    }
}

fn visit(
    result: Result<DirEntry, Error>,
    scope: Option<&Path>,
    batch: &mut Batch,
) -> Result<(), Error> {
    let entry = match result {
        Ok(entry) => entry,
        Err(Error::Loop { .. }) => return Ok(()),
        // A failed follow is reported before filtering. Keep the alias for
        // observation, but never admit it to the index on this evidence.
        Err(Error::WithPath { path, err }) if err.is_io() => {
            if scope.is_some_and(|s| !path.starts_with(s) && !s.starts_with(&path)) {
                return Ok(());
            }
            if fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) {
                if scope.is_none_or(|s| path.starts_with(s)) {
                    batch.push(b'm', &path);
                }
                return Ok(());
            }
            return Err(Error::WithPath { path, err });
        }
        Err(err) if !err.is_io() => return Ok(()), // soft ignore-file parse errors
        Err(err) => return Err(err),
    };
    if entry.depth() == 0 || scope.is_some_and(|s| !entry.path().starts_with(s)) {
        return Ok(());
    }
    if let Some(ty) = entry.file_type() {
        let link = entry.path_is_symlink();
        if ty.is_file() {
            batch.push(if link { b'l' } else { b'f' }, entry.path());
        } else if link && ty.is_dir() {
            batch.push(b'd', entry.path());
        }
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut walk = WalkBuilder::new(".");
    let mut overrides = OverrideBuilder::new(".");
    let mut args = env::args().skip(1);
    let mut scope = None;
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--no-ignore-vcs" => {
                walk.git_global(false).git_ignore(false).git_exclude(false);
            }
            "--glob" | "--iglob" => {
                overrides.case_insensitive(flag == "--iglob")?;
                overrides.add(&args.next().ok_or("missing glob")?)?;
            }
            "--scope" => {
                let relative = PathBuf::from(args.next().ok_or("missing path")?);
                if !relative
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
                {
                    return Err("expected a project-relative scope".into());
                }
                scope = Some(Path::new(".").join(relative));
            }
            _ => return Err(format!("unknown argument {flag}").into()),
        }
    }
    if let Some(target) = scope.clone() {
        // Starting explicitly at the alias would bypass ancestor ignore rules.
        walk.filter_entry(move |item| {
            target.starts_with(item.path()) || item.path().starts_with(&target)
        });
    }
    let threads = thread::available_parallelism().map_or(2, |n| n.get().min(12));
    let failed = AtomicBool::new(false);
    let scope = scope.as_deref();
    walk.hidden(false)
        .follow_links(true)
        .add_custom_ignore_filename(".rgignore")
        .overrides(overrides.build()?)
        .threads(if scope.is_some() { 2 } else { threads })
        .build_parallel()
        .run(|| {
            let mut batch = Batch::default();
            let failed = &failed;
            Box::new(move |item| match visit(item, scope, &mut batch) {
                Ok(()) => WalkState::Continue,
                Err(err) => {
                    eprintln!("{err}");
                    failed.store(true, Ordering::Relaxed);
                    WalkState::Quit
                }
            })
        });
    if failed.load(Ordering::Relaxed) {
        process::exit(2);
    }
    io::stdout().flush()?;
    Ok(())
}
