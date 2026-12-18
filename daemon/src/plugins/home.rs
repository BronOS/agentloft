//! `~` in a folder a person types for a plugin (a folder setting, a linked plugin's folder): expanded to the daemon's
//! home before anything checks the path, as "Open a project" does (D93). No shell is involved; `~user` is refused.

use std::path::{Path, PathBuf};

/// The daemon's home folder, when `HOME` is an absolute path.
pub fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from).filter(|p| p.is_absolute())
}

/// `s` with a leading `~` or `~/` replaced by `home`; refused when the result is not absolute, when it names another
/// person's `~`, or when there is no home to expand. Nothing else is touched: `.`, `..` and links are the caller's.
pub fn expand(s: &str, home: Option<&Path>) -> Result<String, &'static str> {
    let out = if s == "~" || s.starts_with("~/") {
        let home = home.and_then(Path::to_str).ok_or("there is no home folder to expand ~ in")?;
        format!("{home}{}", &s[1..])
    } else if s.starts_with('~') {
        return Err("only ~/ is expanded, not another person's ~");
    } else {
        s.to_string()
    };
    if !Path::new(&out).is_absolute() {
        return Err("a folder is a full path, or ~/…");
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_leading_tilde_is_the_home_folder() {
        let home = Path::new("/h/me");
        assert_eq!(expand("~/x/y", Some(home)), Ok("/h/me/x/y".into()));
        assert_eq!(expand("~", Some(home)), Ok("/h/me".into()));
        assert_eq!(expand("/a/~/b", Some(home)), Ok("/a/~/b".into()), "a ~ further in is a name");
        assert_eq!(expand("~root/x", Some(home)), Err("only ~/ is expanded, not another person's ~"));
        assert_eq!(expand("x/y", Some(home)), Err("a folder is a full path, or ~/…"));
        assert_eq!(expand("", Some(home)), Err("a folder is a full path, or ~/…"));
        assert_eq!(expand("~/x", None), Err("there is no home folder to expand ~ in"));
    }
}
