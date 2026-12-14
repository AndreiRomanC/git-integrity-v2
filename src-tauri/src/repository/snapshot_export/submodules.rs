//! Expand only explicitly selected Git trees/gitlinks, using the exact saved
//! gitlink commit. Never checkout, fetch, or fall back to a parent repository.
use super::*;

#[derive(Default)]
pub(super) struct Exporter {
    registrations: HashMap<(PathBuf, Oid), Vec<(String, String)>>,
    chain: HashSet<(PathBuf, Oid)>,
}
impl Exporter {
    fn module_names(
        &mut self,
        repo: &Repository,
        root: &git2::Tree,
        relative: &Path,
    ) -> Result<Vec<String>, String> {
        let key = (repo.path().to_path_buf(), root.id());
        if !self.registrations.contains_key(&key) {
            let mut records = Vec::new();
            if let Some(entry) = root.get_name(".gitmodules") {
                if !matches!(entry.filemode(), 0o100644 | 0o100755) {
                    return Err("Snapshot .gitmodules is not a regular file".into());
                }
                let root_path = repo.workdir().unwrap_or(repo.path()).to_string_lossy();
                let raw = git(
                    &root_path,
                    &[
                        "config",
                        "--no-includes",
                        "--null",
                        "--blob",
                        &entry.id().to_string(),
                        "--get-regexp",
                        "^submodule\\..*\\.path$",
                    ],
                );
                let raw = match raw {
                    Ok(raw) => raw,
                    Err(e) if e.is_empty() => String::new(),
                    Err(e) => return Err(format!("Cannot read snapshot submodule locations: {e}")),
                };
                for record in raw.split('\0') {
                    if let Some((key, value)) = record.split_once('\n') {
                        if let Some(name) = key
                            .strip_prefix("submodule.")
                            .and_then(|k| k.strip_suffix(".path"))
                        {
                            records.push((value.replace('\\', "/"), name.to_string()));
                        }
                    }
                }
            }
            self.registrations.insert(key.clone(), records);
        }
        Ok(self.registrations[&key]
            .iter()
            .filter(|(path, _)| path == &normalized(relative))
            .map(|(_, name)| name.clone())
            .collect())
    }
    fn repository(
        &mut self,
        repo: &Repository,
        root: &git2::Tree,
        relative: &Path,
        oid: Oid,
    ) -> Result<Repository, String> {
        let usable = |path: &Path| {
            Repository::open(path)
                .ok()
                .filter(|r| r.find_commit(oid).is_ok())
        };
        if let Some(path) = repo.workdir().map(|p| p.join(relative)) {
            if let Some(child) = usable(&path) {
                return Ok(child);
            }
        }
        let common = match fs::read_to_string(repo.path().join("commondir")) {
            Ok(value) => repo.path().join(value.trim()),
            Err(_) => repo.path().to_path_buf(),
        };
        let mut names = self.module_names(repo, root, relative)?;
        names.push(normalized(relative));
        // Current registration can differ from an older .gitmodules snapshot.
        if let Ok(module) = repo.find_submodule(&normalized(relative)) {
            if let Some(name) = module.name() {
                names.push(name.to_string());
            }
        }
        for name in names {
            let safe = safe_relative_path(&name)?;
            if safe.as_os_str().is_empty() {
                continue;
            }
            if let Some(child) = usable(&common.join("modules").join(safe)) {
                return Ok(child);
            }
        }
        Err(format!("Submodule '{}' at commit {oid} is not available locally. Initialize/fetch that submodule and retry the download; its current working files were not substituted.",normalized(relative)))
    }
    pub(super) fn module(
        &mut self,
        repo: &Repository,
        root: &git2::Tree,
        relative: &Path,
        oid: Oid,
        destination: &Path,
        depth: usize,
    ) -> Result<(), String> {
        if depth > 64 {
            return Err("Submodule export nesting limit reached".into());
        }
        let child = self.repository(repo, root, relative, oid)?;
        let key = (
            fs::canonicalize(child.path()).map_err(|e| e.to_string())?,
            oid,
        );
        if !self.chain.insert(key.clone()) {
            return Err(format!(
                "Cyclic submodule history at {}",
                normalized(relative)
            ));
        }
        let tree = child
            .find_commit(oid)
            .and_then(|c| c.tree())
            .map_err(|e| e.message().to_string())?;
        fs::create_dir_all(destination).map_err(|e| e.to_string())?;
        write_new(
            &destination.join(".gitdrilldown-gitlink"),
            format!("{oid}\n").as_bytes(),
        )?;
        let result = self.tree(&child, &tree, &tree, Path::new(""), destination, depth + 1);
        self.chain.remove(&key);
        result
    }
    pub(super) fn tree(
        &mut self,
        repo: &Repository,
        root: &git2::Tree,
        tree: &git2::Tree,
        relative: &Path,
        destination: &Path,
        depth: usize,
    ) -> Result<(), String> {
        if depth > 128 {
            return Err("Snapshot export nesting limit reached".into());
        }
        fs::create_dir_all(destination).map_err(|e| e.to_string())?;
        for entry in tree.iter() {
            let name = entry.name().ok_or("Cannot export a non-UTF-8 Git path")?;
            if !is_safe_export_entry_name(name) {
                return Err(format!("Unsafe snapshot entry: {name}"));
            }
            let target = destination.join(name);
            let path = relative.join(name);
            match entry.kind() {
                Some(ObjectType::Blob) => write_new(
                    &target,
                    repo.find_blob(entry.id())
                        .map_err(|e| e.message().to_string())?
                        .content(),
                )?,
                Some(ObjectType::Tree) => self.tree(
                    repo,
                    root,
                    &repo
                        .find_tree(entry.id())
                        .map_err(|e| e.message().to_string())?,
                    &path,
                    &target,
                    depth + 1,
                )?,
                Some(ObjectType::Commit) if entry.filemode() == 0o160000 => {
                    self.module(repo, root, &path, entry.id(), &target, depth + 1)?
                }
                _ => return Err("Unsupported snapshot entry".into()),
            }
        }
        Ok(())
    }
}
