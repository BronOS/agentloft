//! The approval words (ADR 0030): what a plugin may do, in plain words, generated from its capabilities, never written
//! per plugin and never taken from an index. One order: what runs as the person first (`run`, `terminals.open` with it,
//! programs chosen in settings, write exceptions to the deny list), then write access, then the network (with the
//! line that a plugin's pages can send what they show anywhere, when it has views and any net), then the rest. An
//! update lists only what is new, each line marked new, and then what was already allowed.
//!
//! Pure: the client draws these lines and never rewrites them; a screen's words can be compared with this module.

use std::collections::BTreeSet;

use agentloft_protocol::{Access, CoreIcon, HomeAllow, Manifest, Permission, ProtocolRight, WordPart};

/// One part of a line: plain text, or a name drawn as code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Part {
    Text(String),
    Code(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Run,
    Write,
    Net,
    Page,
    Read,
    Other,
}

/// One permission line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    /// Stable per capability, for diffing and tests.
    pub key: String,
    pub tone: Tone,
    pub icon: &'static str,
    pub text: Vec<Part>,
    pub more: Option<&'static str>,
    pub new: bool,
}

/// A `files` entry: a root (`$project`, `$data`, `$setting:<key>`), read or write, and exact paths under it exempt
/// from the write deny list.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Files {
    pub root: String,
    pub write: bool,
    pub also: Vec<String>,
}

/// What the words are made from: a manifest's capabilities and the parts of it that widen.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Caps {
    /// Program names, absolute paths, `$setting:<key>`.
    pub run: Vec<String>,
    pub files: Vec<Files>,
    /// Hosts, `public`, `$setting:<key>`.
    pub net: Vec<String>,
    /// Authorization hosts.
    pub oauth: Vec<String>,
    pub protocol: Vec<ProtocolRight>,
    pub provides: Vec<String>,
    /// Services used or collected.
    pub uses: Vec<String>,
    pub commands: Vec<String>,
    /// Whether it has any view (a page).
    pub views: bool,
    /// Its skill folders, sorted: instructions every agent in a project it is on reads.
    pub skills: Vec<String>,
    /// It is an agent adapter: the programs it runs are agents it starts, with arguments and settings it chooses.
    pub adapter: bool,
    /// The person's files its agents' home links (the agent reads and changes the person's own) and copies (read).
    pub linked: Vec<String>,
    pub copied: Vec<String>,
    /// The commands its files let its agents run without asking.
    pub allows: Vec<HomeAllow>,
    /// What it opens files with.
    pub openers: Vec<Opens>,
    /// Its backend runs all the time while it is on.
    pub keep_running: bool,
}

/// One opener, by its id, and whether it changes the files opened with it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Opens {
    pub id: String,
    pub write: bool,
}

const SETTING: &str = "$setting:";
/// A `net` entry whose setting is a server's address: here only, so it has its own line.
const SERVER: &str = "$server:";
/// The key of the line on its openers (one for them all), before `read` or `write`.
const OPENS: &str = "opens:";

fn setting(s: &str) -> bool {
    s.starts_with(SETTING)
}

fn t(s: &str) -> Part {
    Part::Text(s.to_string())
}

fn c(s: &str) -> Part {
    Part::Code(s.to_string())
}

/// `a`, `a and b`, `a, b and c`, each as code.
fn list(items: &[&str]) -> Vec<Part> {
    let mut out = Vec::new();
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(t(if i == items.len() - 1 { " and " } else { ", " }));
        }
        out.push(c(item));
    }
    out
}

fn line(key: String, tone: Tone, icon: &'static str, text: Vec<Part>, more: Option<&'static str>) -> Line {
    Line { key, tone, icon, text, more, new: false }
}

/// The words for a protocol right: one arm each, so a new right does not compile without its words.
/// `terminals.open` is drawn with `run` instead (see [`lines`]).
fn right(r: ProtocolRight) -> (&'static str, Vec<Part>) {
    match r {
        ProtocolRight::TerminalsRead => {
            ("term", vec![t("See your terminals' names and which one is in front, and bring one to the front")])
        }
        ProtocolRight::FilesOutside => {
            ("file", vec![t("Read files outside the project that you open from it, read-only")])
        }
        ProtocolRight::FilesOpen => {
            ("file", vec![t("Open files of the project when you click, in what you chose for them")])
        }
        ProtocolRight::LinksOpen => ("external", vec![t("Open links in your browser when you click")]),
        ProtocolRight::TransfersOffer => ("file", vec![t("Offer files for you to download")]),
        ProtocolRight::Notify => ("bell", vec![t("Show notifications")]),
        ProtocolRight::TerminalsOpen => {
            ("warn", vec![t("Open terminals in your projects; what runs in them runs as you")])
        }
        ProtocolRight::AgentsRead => ("term", vec![t("See your agents, what they are doing and their latest replies")]),
        ProtocolRight::AgentsOpen => {
            ("warn", vec![t("Start agents in your projects, which use your accounts and act as you")])
        }
        ProtocolRight::AgentsSend => {
            ("warn", vec![t("Type instructions into your agents, which act on them as if you asked")])
        }
        ProtocolRight::Rooms => {
            ("link", vec![t("Make rooms where your agents message each other and share documents")])
        }
    }
}

/// Every permission of `caps`, in the one order.
pub fn lines(caps: &Caps) -> Vec<Line> {
    let mut out = Vec::new();
    // What runs as the person.
    let named: Vec<&str> = caps.run.iter().map(String::as_str).filter(|r| !setting(r)).collect();
    if !named.is_empty() {
        let (start, end, more) = if caps.adapter {
            ("Starts ", " as you, with settings it chooses", "A program it starts can do anything you can.")
        } else {
            ("Run ", " as you, outside the sandbox", "A program it runs can do anything you can.")
        };
        let mut text = vec![t(start)];
        text.extend(list(&named));
        text.push(t(end));
        out.push(line(format!("run:{}", named.join(",")), Tone::Run, "warn", text, Some(more)));
    }
    if caps.adapter && !(caps.linked.is_empty() && caps.copied.is_empty()) {
        let mut text = vec![t("Reads your ")];
        let parts: Vec<(&str, &str)> = caps
            .linked
            .iter()
            .map(|p| (p.as_str(), " (linked)"))
            .chain(caps.copied.iter().map(|p| (p.as_str(), " (copied)")))
            .collect();
        for (i, (path, how)) in parts.iter().enumerate() {
            if i > 0 {
                text.push(t(if i == parts.len() - 1 { " and " } else { ", " }));
            }
            text.push(c(path));
            text.push(t(how));
        }
        out.push(line(
            format!("home:{}|{}", caps.linked.join(","), caps.copied.join(",")),
            Tone::Read,
            "files",
            text,
            None,
        ));
    }
    for allow in &caps.allows {
        out.push(line(
            format!("allow:{}", allow.command()),
            Tone::Run,
            "warn",
            vec![t("Lets its agents run "), c(allow.command()), t(" without asking you, outside their own sandbox")],
            Some("With it an agent messages the agents in its room, and can send them any file you can read."),
        ));
    }
    if caps.protocol.contains(&ProtocolRight::TerminalsOpen) {
        out.push(line(
            "p:terminals.open".into(),
            Tone::Run,
            "warn",
            vec![t("Open terminals in your projects; what runs in them runs as you")],
            Some("A program in a terminal can do anything you can."),
        ));
    }
    if !caps.skills.is_empty() {
        out.push(line(
            format!("skills:{}", caps.skills.join(",")),
            Tone::Run,
            "warn",
            vec![t("Adds instructions your agents follow")],
            Some("Your agents run as you and do what these instructions say."),
        ));
    }
    if caps.run.iter().any(|r| setting(r)) {
        let text = if caps.adapter {
            "Starts programs you choose in its settings, as you, with settings it chooses"
        } else {
            "Run programs you choose in its settings, as you, outside the sandbox"
        };
        out.push(line(
            "run:$setting".into(),
            Tone::Run,
            "warn",
            vec![t(text)],
            Some("You approve each program when you save it."),
        ));
    }
    for f in caps.files.iter().filter(|f| f.write) {
        for path in &f.also {
            let place = if f.root == "$project" { " in your project" } else { " in a folder you choose" };
            out.push(line(
                format!("also:{}:{path}", f.root),
                Tone::Run,
                "warn",
                vec![t("May change "), c(path), t(place), t(": what it holds may run as you")],
                Some("Hooks and tool settings there run programs."),
            ));
        }
    }
    // Write access.
    for f in caps.files.iter().filter(|f| f.write) {
        let (text, more) = match f.root.as_str() {
            "$project" => (
                vec![t("Read and change files in this project")],
                Some("Never .git, .claude or editor settings folders, unless listed above."),
            ),
            "$data" => (vec![t("Read and change files in its own data folder")], None),
            _ => (
                vec![t("Read and change a folder you choose in its settings")],
                Some("You approve the folder when you save it."),
            ),
        };
        out.push(line(format!("write:{}", f.root), Tone::Write, "pen", text, more));
    }
    if caps.openers.iter().any(|o| o.write) {
        let text = vec![t("Reads and changes the files you open with it")];
        out.push(line(format!("{OPENS}write"), Tone::Write, "pen", text, None));
    }
    // The network.
    let public = caps.net.iter().any(|n| n == "public");
    if public {
        out.push(line(
            "net:public".into(),
            Tone::Net,
            "globe",
            vec![t("Load anything from the public internet")],
            Some("Never your own computer or local network."),
        ));
    }
    for host in caps.net.iter().filter(|n| *n != "public" && !n.starts_with('$')) {
        out.push(line(format!("net:{host}"), Tone::Net, "globe", vec![t("Connect to "), c(host)], None));
    }
    if caps.net.iter().any(|n| setting(n)) {
        out.push(line(
            "net:$setting".into(),
            Tone::Net,
            "globe",
            vec![t("Connect to servers you choose in its settings")],
            Some("You approve each server when you save it. Never your own computer or local network."),
        ));
    }
    if caps.net.iter().any(|n| n.starts_with(SERVER)) {
        out.push(line(
            "net:$server".into(),
            Tone::Net,
            "globe",
            vec![t("Talk to a server at an address you type in its settings")],
            Some("It may be on your own computer or local network. You approve the address when you save it, and it reaches no other."),
        ));
    }
    if caps.views && !caps.net.is_empty() {
        out.push(line(
            "page".into(),
            Tone::Page,
            "info",
            vec![t("Its views can send what they show to any website")],
            Some("A page can leave for another address; the desktop app stops that, a browser cannot."),
        ));
    }
    // The rest.
    if caps.keep_running {
        let text = vec![t("Runs all the time while it is on")];
        out.push(line("keepRunning".into(), Tone::Other, "info", text, Some("Also when none of its views is open.")));
    }
    for f in caps.files.iter().filter(|f| !f.write) {
        let text = match f.root.as_str() {
            "$project" => vec![t("Read files in this project")],
            "$data" => vec![t("Read files in its own data folder")],
            _ => vec![t("Read a folder you choose in its settings")],
        };
        out.push(line(format!("read:{}", f.root), Tone::Read, "files", text, None));
    }
    if !caps.openers.is_empty() && !caps.openers.iter().any(|o| o.write) {
        let text = vec![t("Reads the files you open with it")];
        out.push(line(format!("{OPENS}read"), Tone::Read, "files", text, None));
    }
    for host in &caps.oauth {
        out.push(line(
            format!("oauth:{host}"),
            Tone::Other,
            "key",
            vec![t("Sign in to "), c(host), t(" for you")],
            Some("The sign-in is kept in agentloft's secret store."),
        ));
    }
    for &p in caps.protocol.iter().filter(|p| **p != ProtocolRight::TerminalsOpen) {
        let (icon, text) = right(p);
        // A right worded as a warning is drawn as one: the wire's icons have no warning, the run tone's is it.
        let tone = if icon == "warn" { Tone::Run } else { Tone::Other };
        out.push(line(format!("p:{}", p.name()), tone, icon, text, None));
    }
    for s in &caps.provides {
        out.push(line(
            format!("sp:{s}"),
            Tone::Other,
            "link",
            vec![t("Share data with plugins that use "), c(s)],
            None,
        ));
    }
    for s in &caps.uses {
        out.push(line(
            format!("su:{s}"),
            Tone::Other,
            "link",
            vec![t("Read what other plugins provide as "), c(s)],
            None,
        ));
    }
    for cmd in &caps.commands {
        out.push(line(
            format!("cmd:{cmd}"),
            Tone::Other,
            "term",
            vec![t("Add the command "), c(&format!("aloft {cmd}")), t("; your agents can run it")],
            None,
        ));
    }
    if out.is_empty() {
        out.push(line("none".into(), Tone::Other, "check", vec![t("Nothing beyond its own views and data")], None));
    }
    out
}

/// The words' view of a manifest.
pub fn caps(m: &Manifest) -> Caps {
    let c = &m.capabilities;
    let services = m.contributes.services.as_ref();
    let home = m.contributes.agent.as_ref().and_then(|a| a.home.as_ref());
    // Each name once, in the order first seen (a set, not a scan of the list for each name).
    let mut seen = BTreeSet::new();
    let uses: Vec<String> = services
        .into_iter()
        .flat_map(|s| s.uses.keys().chain(s.collects.iter()))
        .filter(|name| seen.insert(name.as_str()))
        .cloned()
        .collect();
    Caps {
        run: c.run.clone(),
        files: c
            .files
            .iter()
            .map(|f| Files { root: f.root.clone(), write: f.access == Access::Write, also: f.also.clone() })
            .collect(),
        net: c
            .net
            .iter()
            .map(|n| match super::server::settings_of(m).any(|key| n.strip_prefix(SETTING) == Some(key)) {
                true => n.replacen(SETTING, SERVER, 1),
                false => n.clone(),
            })
            .collect(),
        oauth: c.oauth.clone(),
        protocol: c.protocol.clone(),
        provides: services.map(|s| s.provides.keys().cloned().collect()).unwrap_or_default(),
        uses,
        commands: m.contributes.commands.iter().map(|c| c.name.clone()).collect(),
        views: !m.contributes.views.is_empty(),
        skills: m.contributes.skills.iter().map(|s| s.dir.clone()).collect::<BTreeSet<_>>().into_iter().collect(),
        adapter: m.contributes.agent.is_some(),
        linked: home.map(|h| h.link.clone()).unwrap_or_default(),
        copied: home.map(|h| h.copy.clone()).unwrap_or_default(),
        allows: home.map(|h| h.allows.clone()).unwrap_or_default(),
        openers: m.contributes.openers.iter().map(|o| Opens { id: o.id.clone(), write: o.write }).collect(),
        keep_running: m.keep_running,
    }
}

fn icon(name: &str) -> Option<CoreIcon> {
    match name {
        "pen" => Some(CoreIcon::Pen),
        "info" => Some(CoreIcon::Info),
        "check" => Some(CoreIcon::Check),
        "external" => Some(CoreIcon::External),
        _ => None,
    }
}

/// A line as the protocol carries it.
pub fn permission(l: Line) -> Permission {
    Permission {
        key: l.key,
        tone: match l.tone {
            Tone::Run => agentloft_protocol::Tone::Run,
            Tone::Write => agentloft_protocol::Tone::Write,
            Tone::Net => agentloft_protocol::Tone::Net,
            Tone::Page => agentloft_protocol::Tone::Page,
            Tone::Read => agentloft_protocol::Tone::Read,
            Tone::Other => agentloft_protocol::Tone::Other,
        },
        icon: icon(l.icon),
        // Text parts next to each other are one part on the wire.
        text: l.text.into_iter().fold(Vec::new(), |mut out, p| {
            match (p, out.last_mut()) {
                (Part::Text(s), Some(WordPart::Text(last))) => last.push_str(&s),
                (Part::Text(s), _) => out.push(WordPart::Text(s)),
                (Part::Code(code), _) => out.push(WordPart::Code { code }),
            }
            out
        }),
        more: l.more.map(str::to_string),
        new: l.new.then_some(true),
    }
}

/// Every permission of a manifest, in the one order.
pub fn permissions(m: &Manifest) -> Vec<Permission> {
    lines(&caps(m)).into_iter().map(permission).collect()
}

/// What `new` may do that `old` could not; empty: the update needs no approval.
pub fn widening(old: &Manifest, new: &Manifest) -> Vec<Permission> {
    let mut out = widening_lines(&caps(old), &caps(new));
    if old.scope == agentloft_protocol::PluginScope::Project && new.scope == agentloft_protocol::PluginScope::App {
        // One backend for every project it is on: it reaches each of them (their folders through `$project`).
        let mut l = line(
            "scope:app".into(),
            Tone::Read,
            "warn",
            vec![t("Serve every project it is on from one backend, which reaches all of them")],
            Some("Until now each project had its own backend, which reached only that project."),
        );
        l.new = true;
        out.insert(0, l);
    }
    out.into_iter().map(permission).collect()
}

/// On an update: what was already allowed and stays.
pub fn kept(old: &Manifest, new: &Manifest) -> Vec<Permission> {
    kept_lines(&caps(old), &caps(new)).into_iter().map(permission).collect()
}

/// The words for what saving a setting grants (`plugin.settings.grant`, its preview first): one line, its tone the
/// strongest of the grants. Nothing granted (a value cleared) says so.
pub fn for_grants(key: &str, grants: &[super::settings::Grant]) -> Permission {
    use super::settings::GrantKind;
    let of =
        |kind: GrantKind| -> Vec<&str> { grants.iter().filter(|g| g.kind == kind).map(|g| g.value.as_str()).collect() };
    let mut text = Vec::new();
    let mut tone = Tone::Other;
    let mut more = None;
    let mut add = |words: &[Part]| {
        if !text.is_empty() {
            text.push(t("; "));
        }
        text.extend(words.iter().cloned());
    };
    let (run, write, net, read) =
        (of(GrantKind::Program), of(GrantKind::FolderWrite), of(GrantKind::Host), of(GrantKind::FolderRead));
    if !run.is_empty() {
        let mut w = vec![t("Run ")];
        w.extend(list(&run));
        w.push(t(" as you, outside the sandbox"));
        add(&w);
        tone = Tone::Run;
        more = Some("A program it runs can do anything you can.");
    }
    if !write.is_empty() {
        let mut w = vec![t("Read and change ")];
        w.extend(list(&write));
        add(&w);
        if tone == Tone::Other {
            tone = Tone::Write;
        }
    }
    if !net.is_empty() {
        let mut w = vec![t("Connect to ")];
        w.extend(list(&net));
        add(&w);
        if tone == Tone::Other {
            tone = Tone::Net;
        }
    }
    let server = of(GrantKind::Server);
    if !server.is_empty() {
        let mut w = vec![t("Send what it works with to ")];
        w.extend(list(&server));
        w.push(t(" and read the answers"));
        add(&w);
        if tone == Tone::Other {
            tone = Tone::Net;
            let plain = server.iter().any(|s| s.starts_with("http://"));
            more = plain.then_some("The address starts with http: others on the network between could read it.");
        }
    }
    if !read.is_empty() {
        let mut w = vec![t("Read ")];
        w.extend(list(&read));
        add(&w);
        if tone == Tone::Other {
            tone = Tone::Read;
        }
    }
    if text.is_empty() {
        text.push(t("Nothing: the setting is cleared"));
    }
    permission(Line { key: format!("grant:{key}"), tone, icon: "", text, more, new: true })
}

fn added(new: &[String], old: &[String]) -> Vec<String> {
    let old: BTreeSet<&String> = old.iter().collect();
    new.iter().filter(|n| !old.contains(n)).cloned().collect()
}

fn both(new: &[String], old: &[String]) -> Vec<String> {
    let old: BTreeSet<&String> = old.iter().collect();
    new.iter().filter(|n| old.contains(n)).cloned().collect()
}

/// Whether a line's key names the programs listed by name (one line for them all).
fn named_run(key: &str) -> bool {
    key.starts_with("run:") && key != "run:$setting"
}

/// Whether a line's key names the skill folders (one line for them all).
fn skills_line(key: &str) -> bool {
    key.starts_with("skills:")
}

/// Whether a line's key names the person's files an adapter's home reads (one line for them all).
fn home_line(key: &str) -> bool {
    key.starts_with("home:")
}

/// Whether `new`'s home reads a file `old`'s did not, or now links one it only copied (a link reaches the person's own
/// file, a copy only reads it).
fn home_widens(old: &Caps, new: &Caps) -> bool {
    let before: Vec<String> = old.copied.iter().chain(&old.linked).cloned().collect();
    !added(&new.linked, &old.linked).is_empty() || !added(&new.copied, &before).is_empty()
}

/// The openers `new` adds, and those that now also change files.
fn openers_added(old: &Caps, new: &Caps) -> Vec<Opens> {
    let had = |o: &Opens| old.openers.iter().any(|b| b.id == o.id && (b.write || !o.write));
    new.openers.iter().filter(|o| !had(o)).cloned().collect()
}

/// The line for these openers only, if any.
fn openers_line(openers: Vec<Opens>) -> Option<Line> {
    lines(&Caps { openers, ..Caps::default() }).into_iter().find(|l| l.key.starts_with(OPENS))
}

/// The line for these programs only, if any, in the words of what runs them.
fn run_line(programs: Vec<String>, adapter: bool) -> Option<Line> {
    lines(&Caps { run: programs, adapter, ..Caps::default() }).into_iter().find(|l| named_run(&l.key))
}

/// What `new` may do that `old` could not: each line marked new, in the one order. Empty means the update is the
/// same or narrower and needs no approval. A read that became a write, a new exception to the deny list, a first view
/// on a plugin with net (its page line) and guest awareness all count; a write that became a read does not.
pub fn widening_lines(old: &Caps, new: &Caps) -> Vec<Line> {
    let had: BTreeSet<String> = lines(old).into_iter().map(|l| l.key).collect();
    let mut out = Vec::new();
    for l in lines(new) {
        let fresh = if named_run(&l.key) {
            // A plugin that becomes an adapter starts its programs with settings it chooses: all of them are new words.
            if new.adapter && !old.adapter { Some(l) } else { run_line(added(&new.run, &old.run), new.adapter) }
        } else if home_line(&l.key) {
            home_widens(old, new).then_some(l)
        } else if skills_line(&l.key) {
            // A skill folder not there before is new instructions for every agent; one fewer is not.
            (!added(&new.skills, &old.skills).is_empty()).then_some(l)
        } else if l.key.starts_with(OPENS) {
            openers_line(openers_added(old, new))
        } else if let Some(root) = l.key.strip_prefix("read:") {
            (!had.contains(&l.key) && !had.contains(&format!("write:{root}"))).then_some(l)
        } else if l.key == "net:$server" {
            // Each setting is its own grant, as below.
            new.net.iter().any(|n| n.starts_with(SERVER) && !old.net.contains(n)).then_some(l)
        } else if l.key == "net:$setting" || l.key == "run:$setting" {
            // One line words every setting a host or a program comes from, but each is its own grant (a value saved
            // there earlier joins at once): a setting not named before makes the line new again.
            let (now, before) = if l.key == "net:$setting" { (&new.net, &old.net) } else { (&new.run, &old.run) };
            now.iter().any(|r| setting(r) && !before.contains(r)).then_some(l)
        } else {
            (l.key != "none" && !had.contains(&l.key)).then_some(l)
        };
        if let Some(mut l) = fresh {
            l.new = true;
            out.push(l);
        }
    }
    out
}

/// For an update's dialog: what was already allowed and stays, without what a new line replaces (a read that became
/// a write).
pub fn kept_lines(old: &Caps, new: &Caps) -> Vec<Line> {
    let now: BTreeSet<String> = lines(new).into_iter().map(|l| l.key).collect();
    lines(old)
        .into_iter()
        .filter_map(|l| {
            if named_run(&l.key) {
                return if new.adapter && !old.adapter {
                    None
                } else {
                    run_line(both(&new.run, &old.run), new.adapter)
                };
            }
            if home_line(&l.key) {
                return (!home_widens(old, new)).then(|| lines(new).into_iter().find(|l| home_line(&l.key))).flatten();
            }
            if skills_line(&l.key) {
                // Kept when the update adds no folder (a new one makes the line new instead).
                return (!new.skills.is_empty() && added(&new.skills, &old.skills).is_empty())
                    .then(|| lines(new).into_iter().find(|l| skills_line(&l.key)))
                    .flatten();
            }
            if l.key.starts_with(OPENS) {
                // What stays, unless the new line says as much or more.
                let fresh = openers_line(openers_added(old, new)).map(|l| l.tone);
                let before = |o: &&Opens| old.openers.iter().any(|b| b.id == o.id);
                let stays = openers_line(new.openers.iter().filter(before).cloned().collect())?;
                let said = fresh == Some(Tone::Write) || fresh == Some(stays.tone);
                return (!said).then_some(stays);
            }
            (l.key != "none" && now.contains(&l.key)).then_some(l)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    pub(super) fn r(v: &[&str]) -> Vec<ProtocolRight> {
        v.iter().map(|x| serde_json::from_value(serde_json::json!(x)).unwrap()).collect()
    }

    pub(super) fn render(lines: &[Line]) -> Vec<String> {
        lines
            .iter()
            .map(|l| {
                let text: String = l
                    .text
                    .iter()
                    .map(|p| match p {
                        Part::Text(t) => t.clone(),
                        Part::Code(c) => format!("`{c}`"),
                    })
                    .collect();
                format!("{:?}{} {text}", l.tone, if l.new { " new" } else { "" })
            })
            .collect()
    }

    fn reviewer() -> Caps {
        Caps {
            run: s(&["git", "$setting:languageServer"]),
            files: vec![
                Files { root: "$project".into(), write: true, also: s(&[".git/"]) },
                Files { root: "$setting:exports".into(), write: false, also: vec![] },
            ],
            net: s(&["api.github.com", "$setting:host"]),
            oauth: s(&["github.com"]),
            protocol: r(&[
                "notify",
                "terminals.read",
                "terminals.open",
                "links.open",
                "files.outside",
                "transfers.offer",
            ]),
            provides: s(&["reviewer"]),
            uses: s(&["editor"]),
            commands: s(&["review"]),
            views: true,
            skills: s(&["skills/review"]),
            adapter: false,
            linked: vec![],
            copied: vec![],
            allows: vec![],
            openers: vec![],
            keep_running: false,
        }
    }

    /// `run` first, `terminals.open` with it (D23 in the design's words), then write, net, the page line, the rest.
    #[test]
    fn words_order_snapshot() {
        assert_eq!(
            render(&lines(&reviewer())),
            [
                "Run Run `git` as you, outside the sandbox",
                "Run Open terminals in your projects; what runs in them runs as you",
                "Run Adds instructions your agents follow",
                "Run Run programs you choose in its settings, as you, outside the sandbox",
                "Run May change `.git/` in your project: what it holds may run as you",
                "Write Read and change files in this project",
                "Net Connect to `api.github.com`",
                "Net Connect to servers you choose in its settings",
                "Page Its views can send what they show to any website",
                "Read Read a folder you choose in its settings",
                "Other Sign in to `github.com` for you",
                "Other Show notifications",
                "Other See your terminals' names and which one is in front, and bring one to the front",
                "Other Open links in your browser when you click",
                "Other Read files outside the project that you open from it, read-only",
                "Other Offer files for you to download",
                "Other Share data with plugins that use `reviewer`",
                "Other Read what other plugins provide as `editor`",
                "Other Add the command `aloft review`; your agents can run it",
            ]
        );
        assert_eq!(render(&lines(&Caps::default())), ["Other Nothing beyond its own views and data"]);
        let three = Caps { run: s(&["git", "rg", "/opt/bin/x"]), ..Caps::default() };
        assert_eq!(render(&lines(&three)), ["Run Run `git`, `rg` and `/opt/bin/x` as you, outside the sandbox"]);
    }

    #[test]
    fn words_for_terminals_also_and_oauth() {
        let caps = Caps {
            protocol: r(&["terminals.read"]),
            files: vec![Files { root: "$project".into(), write: true, also: s(&[".git/", ".husky/"]) }],
            oauth: s(&["accounts.google.com"]),
            ..Caps::default()
        };
        let words = render(&lines(&caps));
        assert!(words[0].contains("`.git/`") && words[1].contains("`.husky/`"), "{words:?}");
        assert!(
            words
                .iter()
                .any(|w| w == "Other See your terminals' names and which one is in front, and bring one to the front")
        );
        assert!(!words.iter().any(|w| w.contains("what your terminals show")), "names only, never content");
        assert!(words.iter().any(|w| w == "Other Sign in to `accounts.google.com` for you"));
    }

    /// Every right has words of its own, one line each (`right` matches exhaustively, so a new right does not compile
    /// without words); `terminals.open` is drawn with `run`.
    #[test]
    fn no_capability_without_words() {
        let all = r(&[
            "notify",
            "terminals.open",
            "terminals.read",
            "files.outside",
            "links.open",
            "transfers.offer",
            "agents.read",
            "agents.open",
            "agents.send",
            "rooms",
        ]);
        let mut seen = BTreeSet::new();
        for right in all {
            let words = lines(&Caps { protocol: vec![right], ..Caps::default() });
            assert_eq!(words.len(), 1, "{right:?}");
            assert!(seen.insert(render(&words)[0].clone()), "{right:?} has words of its own");
        }
        let tone = |p: &str| lines(&Caps { protocol: r(&[p]), ..Caps::default() })[0].tone;
        assert_eq!(tone("terminals.open"), Tone::Run);
    }

    /// The wire shape the client draws: text and code parts, the tone, `new` only when set.
    #[test]
    fn a_manifest_becomes_permissions() {
        let m: Manifest = serde_json::from_value(serde_json::json!({
            "api": 2, "id": "dev.a.b", "name": "B", "version": "1.0.0", "sdk": "^1.0", "scope": "app", "main": "main.ts",
            "capabilities": { "net": ["api.example.com"], "protocol": ["notify"] },
            "contributes": { "views": [{ "id": "v", "page": "v/index.html", "hosts": ["tab"], "title": "V" }],
                             "commands": [{ "name": "bee", "summary": "s" }] }
        }))
        .unwrap();
        let words = serde_json::to_value(permissions(&m)).unwrap();
        assert_eq!(
            words,
            serde_json::json!([
                { "key": "net:api.example.com", "tone": "net", "text": ["Connect to ", { "code": "api.example.com" }] },
                { "key": "page", "tone": "page", "icon": "info",
                  "text": ["Its views can send what they show to any website"],
                  "more": "A page can leave for another address; the desktop app stops that, a browser cannot." },
                { "key": "p:notify", "tone": "other", "text": ["Show notifications"] },
                { "key": "cmd:bee", "tone": "other",
                  "text": ["Add the command ", { "code": "aloft bee" }, "; your agents can run it"] },
            ])
        );
        let mut wider = m.clone();
        wider.capabilities.run.push("git".into());
        let fresh = serde_json::to_value(widening(&m, &wider)).unwrap();
        assert_eq!(fresh[0]["key"], "run:git");
        assert_eq!(fresh[0]["new"], true);
        assert_eq!(kept(&m, &wider).len(), 4);
        assert!(widening(&wider, &m).is_empty(), "a narrowing asks nothing");
    }

    #[test]
    fn widening_lists_only_new() {
        let old = Caps {
            run: s(&["git"]),
            files: vec![Files { root: "$project".into(), write: false, also: vec![] }],
            net: s(&["api.github.com"]),
            protocol: r(&["notify"]),
            views: true,
            ..Caps::default()
        };
        assert!(widening_lines(&old, &old).is_empty(), "the same asks nothing");
        let narrower = Caps { run: vec![], protocol: vec![], ..old.clone() };
        assert!(widening_lines(&old, &narrower).is_empty(), "a narrowing applies at once");
        let new = Caps {
            run: s(&["git", "gh"]),
            files: vec![Files { root: "$project".into(), write: true, also: vec![] }],
            net: s(&["api.github.com", "uploads.github.com"]),
            protocol: r(&["notify", "links.open"]),
            ..old.clone()
        };
        assert_eq!(
            render(&widening_lines(&old, &new)),
            [
                "Run new Run `gh` as you, outside the sandbox",
                "Write new Read and change files in this project",
                "Net new Connect to `uploads.github.com`",
                "Other new Open links in your browser when you click",
            ]
        );
        assert_eq!(
            render(&kept_lines(&old, &new)),
            [
                "Run Run `git` as you, outside the sandbox",
                "Net Connect to `api.github.com`",
                "Page Its views can send what they show to any website",
                "Other Show notifications"
            ],
            "the read became a write: it is not listed again"
        );
    }

    /// A first view on a plugin with net gains the page line, so it asks again (D18's line counts as wider).
    #[test]
    fn a_new_view_on_a_plugin_with_net_widens() {
        let old = Caps { net: s(&["api.example.com"]), ..Caps::default() };
        let new = Caps { views: true, ..old.clone() };
        assert_eq!(render(&widening_lines(&old, &new)), ["Page new Its views can send what they show to any website"]);
        let with_view = Caps { views: true, ..Caps::default() };
        assert!(widening_lines(&with_view, &Caps { views: true, ..with_view.clone() }).is_empty());
    }

    #[test]
    fn a_new_exception_on_a_writable_root_adds_only_itself() {
        let old = Caps { files: vec![Files { root: "$project".into(), write: true, also: vec![] }], ..Caps::default() };
        let new = Caps {
            files: vec![Files { root: "$project".into(), write: true, also: s(&[".git/"]) }],
            ..Caps::default()
        };
        assert_eq!(
            render(&widening_lines(&old, &new)),
            ["Run new May change `.git/` in your project: what it holds may run as you"]
        );
    }

    fn opens(openers: &[(&str, bool)]) -> Caps {
        let openers = openers.iter().map(|(id, write)| Opens { id: id.to_string(), write: *write }).collect();
        Caps { openers, ..Caps::default() }
    }

    /// One line for all its openers, the strongest of them.
    #[test]
    fn openers_say_what_they_do_with_the_files() {
        let reads = "Read Reads the files you open with it";
        let writes = "Write Reads and changes the files you open with it";
        assert_eq!(render(&lines(&opens(&[("pdf", false), ("png", false)]))), [reads]);
        assert_eq!(render(&lines(&opens(&[("pdf", false), ("code", true)]))), [writes]);
    }

    /// An update that adds an opener or `write` asks again; one that takes them away does not.
    #[test]
    fn a_new_opener_or_its_write_widens() {
        let reads = ["Read new Reads the files you open with it"];
        let writes = ["Write new Reads and changes the files you open with it"];
        let kept = "Read Reads the files you open with it";
        let kept_write = "Write Reads and changes the files you open with it";
        let one = opens(&[("a", false)]);
        for (old, new, fresh, stays) in [
            (Caps::default(), one.clone(), &reads[..], &[][..]),
            (one.clone(), one.clone(), &[], &[kept]),
            (one.clone(), opens(&[("a", true)]), &writes, &[]),
            (one.clone(), opens(&[("a", false), ("b", false)]), &reads, &[]),
            (one.clone(), opens(&[("a", false), ("b", true)]), &writes, &[]),
            (opens(&[("a", true)]), opens(&[("a", true), ("b", false)]), &reads, &[kept_write]),
            (opens(&[("a", true)]), one.clone(), &[], &[kept]),
            (opens(&[("a", true), ("b", false)]), one.clone(), &[], &[kept]),
            (one.clone(), Caps::default(), &[], &[]),
        ] {
            assert_eq!(render(&widening_lines(&old, &new)), fresh, "{:?} to {:?}", old.openers, new.openers);
            assert_eq!(render(&kept_lines(&old, &new)), stays, "{:?} to {:?}", old.openers, new.openers);
        }
    }

    #[test]
    fn a_grant_has_its_words() {
        use crate::plugins::settings::{Grant, GrantKind};
        let g = |kind, v: &str| Grant { kind, value: v.into() };
        let words = serde_json::to_value(for_grants(
            "lsp",
            &[g(GrantKind::Program, "rust-analyzer"), g(GrantKind::FolderRead, "/src")],
        ))
        .unwrap();
        assert_eq!(words["tone"], "run");
        assert_eq!(
            words["text"],
            serde_json::json!(["Run ", { "code": "rust-analyzer" }, " as you, outside the sandbox; Read ", { "code": "/src" }])
        );
        assert_eq!(for_grants("x", &[g(GrantKind::Host, "h.org")]).tone, agentloft_protocol::Tone::Net);
        assert_eq!(for_grants("x", &[]).tone, agentloft_protocol::Tone::Other);
        let server = |at| serde_json::to_value(for_grants("x", &[g(GrantKind::Server, at)])).unwrap();
        let plain = server("http://10.0.0.5:8080");
        assert_eq!(plain["tone"], "net");
        let words = serde_json::json!(["Send what it works with to ", { "code": "http://10.0.0.5:8080" }, " and read the answers"]);
        assert_eq!(plain["text"], words);
        assert!(plain["more"].as_str().unwrap().contains("others on the network"), "{plain}");
        assert!(server("https://models.example.org")["more"].is_null());
    }
}

#[cfg(test)]
mod scope_tests {
    use super::tests::{r, render};
    use super::*;

    fn at(scope: &str) -> Manifest {
        serde_json::from_value(serde_json::json!({
            "api": 2, "id": "dev.a.b", "name": "B", "version": "1.0.0", "sdk": "^1.0", "scope": scope, "main": "main.ts",
            "capabilities": { "files": [{ "root": "$project", "access": "read" }] }
        }))
        .unwrap()
    }

    /// From one backend per project to one for every project: that backend now reaches each project's folder through
    /// `$project`, so the update asks again, and says so.
    #[test]
    fn a_project_plugin_becoming_an_app_plugin_is_a_widening() {
        let wider = widening(&at("project"), &at("app"));
        assert!(!wider.is_empty(), "the update dialog asks");
        let said = serde_json::to_string(&wider).unwrap();
        assert!(said.contains("every project"), "{said}");
        assert!(widening(&at("app"), &at("project")).is_empty(), "narrower is no widening");
        assert!(widening(&at("app"), &at("app")).is_empty());
    }

    fn with(caps: serde_json::Value) -> Manifest {
        serde_json::from_value(serde_json::json!({
            "api": 2, "id": "dev.a.b", "name": "B", "version": "1.0.0", "sdk": "^1.0", "scope": "app", "main": "main.ts",
            "capabilities": caps
        }))
        .unwrap()
    }

    fn with_skills(dirs: &[&str]) -> Manifest {
        let mut m = with(serde_json::json!({}));
        m.contributes.skills = dirs.iter().map(|d| agentloft_protocol::SkillDecl { dir: d.to_string() }).collect();
        m
    }

    /// A skill is instructions every agent follows: its line says so, a folder added by an update asks again (each
    /// folder in any order), and one fewer or the same does not.
    #[test]
    fn a_new_skill_widens() {
        let one = with_skills(&["skills/review"]);
        let two = with_skills(&["skills/test", "skills/review"]);
        assert_eq!(render(&lines(&caps(&one))), ["Run Adds instructions your agents follow"], "the words for a skill");
        assert_eq!(render(&widening_lines(&caps(&one), &caps(&two))), ["Run new Adds instructions your agents follow"]);
        assert!(widening(&one, &two).iter().all(|p| p.new == Some(true)), "marked new");
        assert!(!widening(&with_skills(&[]), &one).is_empty(), "a first skill");
        assert!(widening(&two, &one).is_empty(), "one fewer");
        assert!(widening(&two, &with_skills(&["skills/review", "skills/test"])).is_empty(), "the same, reordered");
        assert_eq!(render(&kept_lines(&caps(&two), &caps(&one))), ["Run Adds instructions your agents follow"]);
        assert!(kept_lines(&caps(&one), &caps(&two)).is_empty(), "the new line replaces it");
    }

    /// Running all the time is said, and an update that begins it asks again; one that ends it does not.
    #[test]
    fn running_all_the_time_is_said_and_widens() {
        let lazy = with(serde_json::json!({}));
        let kept = Manifest { keep_running: true, ..lazy.clone() };
        let said = "Runs all the time while it is on";
        assert_eq!(render(&lines(&caps(&kept))), [format!("Other {said}")]);
        assert!(!render(&lines(&caps(&lazy))).iter().any(|l| l.contains(said)));
        assert_eq!(render(&widening_lines(&caps(&lazy), &caps(&kept))), [format!("Other new {said}")]);
        assert_eq!(widening(&lazy, &kept).len(), 1, "the update dialog asks");
        assert!(widening(&kept, &lazy).is_empty() && widening(&kept, &kept).is_empty());
        assert_eq!(render(&kept_lines(&caps(&kept), &caps(&kept))), [format!("Other {said}")]);
    }

    /// A right worded as a warning (it acts as the person: types into their agents, starts agents or terminals) is drawn
    /// as one on the wire: the run tone, whose icon is the warning; the others keep the plain tone.
    #[test]
    fn warning_rights_are_drawn_as_warnings() {
        let caps = Caps { protocol: r(&["agents.read", "agents.open", "agents.send", "notify"]), ..Caps::default() };
        let drawn: Vec<_> = lines(&caps).into_iter().map(permission).map(|p| (p.key, p.tone)).collect();
        use agentloft_protocol::Tone as W;
        assert_eq!(
            drawn,
            [
                ("p:agents.read".to_string(), W::Other),
                ("p:agents.open".to_string(), W::Run),
                ("p:agents.send".to_string(), W::Run),
                ("p:notify".to_string(), W::Other),
            ]
        );
    }

    /// The agent rights' words, as the approval shows them.
    #[test]
    fn agent_rights_have_their_words() {
        let caps = Caps { protocol: r(&["agents.read", "agents.open", "agents.send"]), ..Caps::default() };
        assert_eq!(
            render(&lines(&caps)),
            [
                "Other See your agents, what they are doing and their latest replies",
                "Run Start agents in your projects, which use your accounts and act as you",
                "Run Type instructions into your agents, which act on them as if you asked",
            ]
        );
    }

    fn adapter(run: &[&str], link: &[&str], copy: &[&str]) -> Manifest {
        serde_json::from_value(serde_json::json!({
            "api": 2, "id": "dev.a.cli", "name": "Cli", "version": "1.0.0", "sdk": "^1.0", "scope": "app",
            "main": "main.ts",
            "capabilities": { "run": run },
            "contributes": { "agent": { "id": "cli", "label": "Cli", "mark": "C",
                "home": { "env": "CLI_HOME", "link": link, "copy": copy } } }
        }))
        .unwrap()
    }

    /// An adapter starts its programs with arguments and settings it chooses, and its home reads the person's files:
    /// a linked one is the person's own, a copied one is read.
    #[test]
    fn an_adapter_s_words_name_its_programs_and_home() {
        let m = adapter(&["cli"], &["~/.cli/auth.json"], &["~/.cli/config.toml", "~/.cli/rules.md"]);
        assert_eq!(
            render(&lines(&caps(&m))),
            [
                "Run Starts `cli` as you, with settings it chooses",
                "Read Reads your `~/.cli/auth.json` (linked), `~/.cli/config.toml` (copied) and `~/.cli/rules.md` (copied)",
            ]
        );
        assert_eq!(
            render(&lines(&caps(&adapter(&["cli"], &[], &[])))),
            ["Run Starts `cli` as you, with settings it chooses"]
        );
        // A command its files allow without a question is said, and an update that adds it asks.
        let mut allows = adapter(&["cli"], &[], &[]);
        allows.contributes.agent.as_mut().unwrap().home.as_mut().unwrap().allows = vec![HomeAllow::AloftRoom];
        let said = "Run Lets its agents run `aloft room` without asking you, outside their own sandbox";
        assert_eq!(render(&lines(&caps(&allows)))[1], said);
        let fresh = widening_lines(&caps(&adapter(&["cli"], &[], &[])), &caps(&allows));
        assert_eq!(render(&fresh), [said.replacen("Run", "Run new", 1)]);
        // A program the person picks in its settings: still started by the adapter, with settings it chooses.
        assert_eq!(
            render(&lines(&caps(&adapter(&["$setting:agent"], &[], &[])))),
            ["Run Starts programs you choose in its settings, as you, with settings it chooses"]
        );
    }

    /// An update that reads a new file, or links one it only copied, asks again; one that reads fewer does not. A
    /// plugin that becomes an adapter asks again for its programs.
    #[test]
    fn a_wider_home_widens() {
        let one = adapter(&["cli"], &["~/a"], &["~/b"]);
        let fresh = |old: &Manifest, new: &Manifest| render(&widening_lines(&caps(old), &caps(new)));
        assert_eq!(
            fresh(&one, &adapter(&["cli"], &["~/a"], &["~/b", "~/c"])),
            ["Read new Reads your `~/a` (linked), `~/b` (copied) and `~/c` (copied)"]
        );
        assert_eq!(
            fresh(&one, &adapter(&["cli"], &["~/a", "~/b"], &[])),
            ["Read new Reads your `~/a` (linked) and `~/b` (linked)"],
            "a copy now linked"
        );
        assert!(fresh(&one, &adapter(&["cli"], &[], &["~/a", "~/b"])).is_empty(), "a link now only copied");
        assert!(fresh(&one, &adapter(&["cli"], &["~/a"], &[])).is_empty(), "one fewer");
        assert_eq!(
            render(&kept_lines(&caps(&one), &caps(&adapter(&["cli"], &["~/a"], &[])))),
            ["Run Starts `cli` as you, with settings it chooses", "Read Reads your `~/a` (linked)"]
        );
        let mut plain = adapter(&["cli"], &[], &[]);
        plain.contributes.agent = None;
        assert_eq!(render(&lines(&caps(&plain))), ["Run Run `cli` as you, outside the sandbox"]);
        assert_eq!(
            fresh(&plain, &adapter(&["cli"], &[], &[])),
            ["Run new Starts `cli` as you, with settings it chooses"]
        );
        assert!(kept_lines(&caps(&plain), &caps(&adapter(&["cli"], &[], &[]))).is_empty(), "the new line replaces it");
    }

    /// One more setting a host or a program comes from is one more grant (a value saved there earlier joins Deno's
    /// flags at once), though the line that words them is the same: the update asks.
    #[test]
    fn another_setting_reference_is_a_widening() {
        let one = with(serde_json::json!({ "net": ["$setting:host1"], "run": ["$setting:lsp"] }));
        let two_hosts =
            with(serde_json::json!({ "net": ["$setting:host1", "$setting:host2"], "run": ["$setting:lsp"] }));
        let two_runs = with(serde_json::json!({ "net": ["$setting:host1"], "run": ["$setting:lsp", "$setting:fmt"] }));
        assert!(!widening(&one, &two_hosts).is_empty(), "a second host setting");
        assert!(!widening(&one, &two_runs).is_empty(), "a second program setting");
        assert!(widening(&two_hosts, &one).is_empty(), "one fewer is no widening");
        assert!(widening(&one, &one).is_empty());
    }

    /// A server's address has its own line, for it may be at home; and a second one, or a host that becomes one, asks.
    #[test]
    fn a_server_setting_has_its_own_line() {
        let of = |fields: &[(&str, &str)]| {
            let net: Vec<String> = fields.iter().map(|(key, _)| format!("$setting:{key}")).collect();
            let mut m = with(serde_json::json!({ "net": net }));
            let fields: Vec<_> =
                fields.iter().map(|(k, t)| serde_json::json!({ "key": k, "type": t, "label": k })).collect();
            m.contributes.settings = serde_json::from_value(serde_json::json!({ "fields": fields })).unwrap();
            m
        };
        let line = "Net Talk to a server at an address you type in its settings";
        let one = of(&[("model", "server")]);
        assert_eq!(render(&lines(&caps(&one))), [line]);
        let host = of(&[("model", "host")]);
        assert_eq!(render(&lines(&caps(&host))), ["Net Connect to servers you choose in its settings"]);
        assert!(!widening(&one, &of(&[("model", "server"), ("b", "server")])).is_empty());
        assert!(!widening(&host, &one).is_empty() && !widening(&one, &host).is_empty());
        assert!(widening(&one, &one).is_empty());
    }
}
