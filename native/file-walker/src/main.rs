//! One ignore-aware walk for the project index. Each record is one kind byte,
//! a UTF-8 path relative to the project root and a NUL terminator.
use ignore::{overrides::OverrideBuilder, DirEntry, Error, WalkBuilder, WalkState};
use std::collections::HashSet;
use std::io::{self, BufWriter, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::{env, fs, process, thread};

#[derive(Default)]
struct Scope {
    roots: HashSet<PathBuf>,
    ancestors: HashSet<PathBuf>,
}

impl Scope {
    fn add(&mut self, relative: &Path) -> Result<(), &'static str> {
        if relative.as_os_str().is_empty()
            || !relative
                .components()
                .all(|c| matches!(c, Component::Normal(_)))
        {
            return Err("expected a project-relative scope");
        }
        let root = Path::new(".").join(relative);
        self.ancestors
            .extend(root.ancestors().skip(1).map(Path::to_owned));
        self.roots.insert(root);
        Ok(())
    }

    fn includes(&self, path: &Path) -> bool {
        self.roots.is_empty() || path.ancestors().any(|part| self.roots.contains(part))
    }
}

struct Listing {
    scope: Scope,
    output: Mutex<BufWriter<io::Stdout>>,
}

impl Listing {
    fn emit(&self, kind: u8, path: &Path) {
        let relative = path.strip_prefix(".").unwrap_or(path).to_string_lossy();
        let mut output = self.output.lock().unwrap();
        if write!(output, "{}{}\0", kind as char, relative).is_err() {
            process::exit(2);
        }
    }

    fn filter(&self, item: &DirEntry) -> bool {
        // Start at the project root to honor ancestor ignore rules. Only
        // descend through ancestors of the requested paths and their subtrees.
        let path = item.path();
        if !self.scope.includes(path) {
            return self.scope.ancestors.contains(path);
        }
        let Some(ty) = item.file_type() else {
            return false;
        };
        if ty.is_file() {
            // The ignore engine has applied every filter at this point.
            // Emit leaves directly, avoiding a queued work item per file.
            self.emit(if item.path_is_symlink() { b'l' } else { b'f' }, path);
            return false;
        }
        if ty.is_dir() && item.path_is_symlink() {
            self.emit(b'd', path);
        }
        ty.is_dir()
    }

    fn error(&self, error: Error) {
        // A failed follow is reported before filtering. Keep the alias for
        // observation, but never admit it to the index on this evidence.
        if let Error::WithPath { path, err } = &error {
            if err.is_io() && fs::symlink_metadata(path).is_ok_and(|m| m.is_symlink()) {
                if self.scope.includes(path) {
                    self.emit(b'm', path);
                }
                return;
            }
        }
        // Like ripgrep, tolerate bad ignore patterns and ancestor cycles.
        if error.is_io() {
            eprintln!("{error}");
            process::exit(2);
        }
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut walk = WalkBuilder::new(".");
    let mut overrides = OverrideBuilder::new(".");
    let mut args = env::args().skip(1);
    let mut scope = Scope::default();
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--no-ignore-vcs" => {
                walk.git_global(false).git_ignore(false).git_exclude(false);
            }
            "--glob" | "--iglob" => {
                overrides.case_insensitive(flag == "--iglob")?;
                overrides.add(&args.next().ok_or("missing glob")?)?;
            }
            "--scope" => scope.add(Path::new(&args.next().ok_or("missing path")?))?,
            _ => return Err(format!("unknown argument {flag}").into()),
        }
    }

    let threads = if scope.roots.is_empty() {
        thread::available_parallelism().map_or(2, |n| n.get().min(12))
    } else {
        2
    };
    let listing = Arc::new(Listing {
        scope,
        output: Mutex::new(BufWriter::with_capacity(32768, io::stdout())),
    });
    let filter = Arc::clone(&listing);
    walk.hidden(false)
        .follow_links(true)
        .add_custom_ignore_filename(".rgignore")
        .overrides(overrides.build()?)
        .filter_entry(move |item| filter.filter(item))
        .threads(threads)
        .build_parallel()
        .run(|| {
            Box::new(|result| {
                if let Err(error) = result {
                    listing.error(error);
                }
                WalkState::Continue
            })
        });
    listing.output.lock().unwrap().flush()?;
    Ok(())
}
