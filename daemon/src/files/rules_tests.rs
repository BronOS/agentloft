use std::collections::BTreeMap;

use proptest::prelude::*;

use super::*;

const PLUGINS: [&str; 3] = ["agentloft.edit", "acme.one", "acme.two"];
const PROJECTS: usize = 2;
const KINDS: [&str; 6] = [".ts", ".d.ts", "Dockerfile", ".png", "package.json", ".json"];
/// A file, whether it is text, and its kinds from the closest.
const FILES: [(&str, bool, &[&str]); 7] = [
    ("src/a.ts", true, &["a.ts", ".ts"]),
    ("SRC/B.D.TS", true, &["b.d.ts", ".d.ts", ".ts"]),
    ("deep/dockerfile", true, &["dockerfile"]),
    ("a.png", false, &["a.png", ".png"]),
    ("Package.json", true, &["package.json", ".json"]),
    ("notes.txt", true, &["notes.txt", ".txt"]),
    ("a.bin", false, &["a.bin", ".bin"]),
];

fn id(plugin: usize) -> PluginId {
    PluginId(PLUGINS[plugin].into())
}

fn decl(id: &str, files: &[&str], place: Option<&str>) -> OpenerDecl {
    let mut o = serde_json::json!({"id": id, "title": id, "view": "v", "files": files});
    if let Some(place) = place {
        o["place"] = place.into();
    }
    serde_json::from_value(o).unwrap()
}

/// What a version of a plugin opens. Its openers `own` and `also` both name every kind; `swap`: `also` is the first.
#[derive(Debug, Clone, Default)]
struct Version {
    kinds: Vec<&'static str>,
    swap: bool,
}

impl Version {
    /// The one that gets its kinds: the first that names them.
    fn first(&self) -> &'static str {
        if self.swap { "also" } else { "own" }
    }

    /// With a general editor, `any`.
    fn openers(&self) -> Vec<OpenerDecl> {
        let (first, second) = if self.swap { ("also", "own") } else { ("own", "also") };
        vec![decl("any", &["*"], None), decl(first, &self.kinds, None), decl(second, &self.kinds, None)]
    }

    fn names(&self, kind: &str) -> bool {
        self.kinds.iter().any(|k| k.to_lowercase() == kind)
    }
}

fn opener(plugin: usize, opener: &str) -> FileOpener {
    FileOpener::Plugin { plugin: id(plugin), opener: opener.into() }
}

#[derive(Debug, Clone)]
enum Op {
    Install {
        plugin: usize,
        version: Version,
        take: bool,
    },
    Update {
        plugin: usize,
        version: Version,
    },
    Choose {
        kind: String,
        plugin: usize,
        opener: &'static str,
    },
    /// "Always open ... this way" on this file, in this project.
    Always {
        file: usize,
        project: usize,
        plugin: usize,
        opener: &'static str,
    },
    ChooseForAll {
        plugin: usize,
    },
    /// The person's command or the system's app, for a kind or (none) for every file.
    ChooseOwn {
        kind: Option<String>,
        own: Has,
    },
    Uninstall {
        plugin: usize,
        forget: bool,
    },
    Switch {
        plugin: usize,
        project: usize,
        on: bool,
    },
    Crash {
        plugin: usize,
        project: usize,
        down: bool,
    },
}

fn op() -> impl Strategy<Value = Op> {
    let plugin = 0..PLUGINS.len();
    let version = || {
        let kinds = proptest::sample::subsequence(KINDS.to_vec(), 0..=KINDS.len());
        (kinds, any::<bool>()).prop_map(|(kinds, swap)| Version { kinds, swap })
    };
    let named = proptest::sample::select(vec!["any", "own", "also"]);
    let kind = proptest::sample::select(KINDS.to_vec()).prop_map(str::to_lowercase);
    let own_kind = kind.clone();
    prop_oneof![
        3 => (plugin.clone(), version(), any::<bool>())
            .prop_map(|(plugin, version, take)| Op::Install { plugin, version, take }),
        3 => (plugin.clone(), version()).prop_map(|(plugin, version)| Op::Update { plugin, version }),
        2 => (kind, plugin.clone(), named.clone()).prop_map(|(kind, plugin, opener)| Op::Choose { kind, plugin, opener }),
        2 => (0..FILES.len(), 0..PROJECTS, plugin.clone(), named)
            .prop_map(|(file, project, plugin, opener)| Op::Always { file, project, plugin, opener }),
        1 => plugin.clone().prop_map(|plugin| Op::ChooseForAll { plugin }),
        2 => (proptest::option::weighted(0.8, own_kind), proptest::sample::select(vec![Has::Command, Has::System]))
            .prop_map(|(kind, own)| Op::ChooseOwn { kind, own }),
        2 => (plugin.clone(), any::<bool>()).prop_map(|(plugin, forget)| Op::Uninstall { plugin, forget }),
        2 => (plugin.clone(), 0..PROJECTS, any::<bool>())
            .prop_map(|(plugin, project, on)| Op::Switch { plugin, project, on }),
        1 => (plugin, 0..PROJECTS, any::<bool>())
            .prop_map(|(plugin, project, down)| Op::Crash { plugin, project, down }),
    ]
}

/// Whose claim to a kind it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Who {
    Plugin(usize),
    Person,
}

/// What a claim names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Has {
    Opener(usize, &'static str),
    Command,
    System,
}

impl Has {
    fn of(self, plugin: usize) -> bool {
        matches!(self, Has::Opener(p, _) if p == plugin)
    }

    fn opener(self) -> FileOpener {
        match self {
            Has::Opener(p, o) => opener(p, o),
            Has::Command => FileOpener::Command { argv: vec!["nvim".into(), "{file}".into()] },
            Has::System => FileOpener::System,
        }
    }
}

/// Who asks: the person in the app here, in a browser (and an agent), and a plugin that may not open terminals.
const ASKED: [(bool, bool); 3] = [(true, true), (true, false), (false, false)];

/// The plain model, from the owner's words. "The latest wins": an install and a choice are claims with a time, and of the
/// closest kind claimed, the latest that can be used has the file. "Only a new install takes over, never an update": what
/// updates brought stands in a queue of its own, asked only when no claim has the file, and there the first keeps it.
#[derive(Default)]
struct Model {
    installed: [Option<Version>; 3],
    on: [[bool; PROJECTS]; 3],
    down: [[bool; PROJECTS]; 3],
    /// The kind (none: every file) and who claims it, to the time and the opener.
    claims: BTreeMap<(Option<String>, Who), (i64, Has)>,
    /// What updates brought, the first one first; of one update, the closer kinds first.
    brought: Vec<(String, usize, &'static str)>,
    now: i64,
}

impl Model {
    /// A command starts, and the system's app opens, only for somebody who may have that done: else the next one counts.
    fn opens(&self, project: usize, file: (&str, bool, &[&str]), asked: (bool, bool)) -> (FileOpener, FilePlace) {
        let (_, text, kinds) = file;
        let can = |p: usize, opener: &str| {
            let there = self.on[p][project] && !self.down[p][project];
            let Some(version) = self.installed[p].as_ref().filter(|_| there) else { return false };
            if opener == "any" { text } else { kinds.iter().any(|k| version.names(k)) }
        };
        let claimed = |kind: Option<&str>| {
            let may = |has: Has| match has {
                Has::Opener(p, o) => can(p, o),
                // It runs in a terminal: every file that is not text is not for it.
                Has::Command => asked.0 && (kind.is_some() || text),
                Has::System => asked.1,
            };
            let claims = self.claims.iter().filter(|((k, _), (_, has))| k.as_deref() == kind && may(*has));
            claims.max_by_key(|(_, (at, _))| *at).map(|((_, who), (_, has))| {
                (has.opener(), if *who == Who::Person { FilePlace::Overlay } else { FilePlace::Tab })
            })
        };
        if let Some(has) = kinds.iter().find_map(|kind| claimed(Some(kind))) {
            return has;
        }
        if let Some((_, p, o)) = self.brought.iter().find(|(kind, p, o)| kinds.contains(&kind.as_str()) && can(*p, o)) {
            return (opener(*p, o), FilePlace::Tab);
        }
        // By plugin id, agentloft's own first.
        let general = || [0, 1, 2].into_iter().find(|p| can(*p, "any")).map(|p| (opener(p, "any"), FilePlace::Tab));
        claimed(None).or_else(general).unwrap_or((FileOpener::Card, FilePlace::Tab))
    }

    fn claim(&mut self, kind: Option<String>, who: Who, has: Has) {
        self.now += 1;
        self.claims.insert((kind, who), (self.now, has));
    }

    fn run(&mut self, op: &Op) {
        match op.clone() {
            Op::Install { plugin, version, take } => {
                self.claims.retain(|(_, who), (_, has)| !has.of(plugin) || (take && *who == Who::Person));
                for kind in version.kinds.iter().filter(|_| take) {
                    self.claim(Some(kind.to_lowercase()), Who::Plugin(plugin), Has::Opener(plugin, version.first()));
                }
                self.installed[plugin] = Some(version);
                self.on[plugin] = [true; PROJECTS];
            }
            Op::Update { plugin, version } => {
                let was = self.installed[plugin].replace(version.clone()).unwrap();
                let still = |kind: &str| version.names(kind);
                self.claims.retain(|(kind, who), _| *who != Who::Plugin(plugin) || still(kind.as_ref().unwrap()));
                self.brought.retain(|(kind, p, _)| *p != plugin || still(kind));
                // What it has goes to the opener that names it first now.
                let mine = self.claims.iter_mut().filter(|((_, who), _)| *who == Who::Plugin(plugin));
                mine.for_each(|(_, claim)| claim.1 = Has::Opener(plugin, version.first()));
                self.brought.iter_mut().filter(|(_, p, _)| *p == plugin).for_each(|b| b.2 = version.first());
                let new = version.kinds.iter().map(|k| k.to_lowercase()).filter(|k| !was.names(k));
                let mut new: Vec<_> = new.map(|kind| (kind, plugin, version.first())).collect();
                new.sort_by_key(|(kind, ..)| std::cmp::Reverse(kind.len()));
                self.brought.extend(new);
            }
            Op::Choose { kind, plugin, opener } => self.claim(Some(kind), Who::Person, Has::Opener(plugin, opener)),
            Op::Always { .. } => unreachable!("run as the choice it makes"),
            Op::ChooseForAll { plugin } => self.claim(None, Who::Person, Has::Opener(plugin, "any")),
            Op::ChooseOwn { kind, own } => self.claim(kind, Who::Person, own),
            Op::Uninstall { plugin, forget } => {
                self.installed[plugin] = None;
                self.claims.retain(|(_, who), (_, has)| !has.of(plugin) || (*who == Who::Person && !forget));
                self.brought.retain(|(_, p, _)| *p != plugin);
            }
            Op::Switch { plugin, project, on } => self.on[plugin][project] = on,
            Op::Crash { plugin, project, down } => self.down[plugin][project] = down,
        }
    }

    fn offers(&self, project: usize) -> Vec<Offer> {
        let mut all = Vec::new();
        for p in [1, 2, 0] {
            let there = self.on[p][project] && !self.down[p][project];
            let version = self.installed[p].as_ref().filter(|_| there);
            all.extend(version.into_iter().flat_map(Version::openers).map(|opener| Offer { plugin: id(p), opener }));
        }
        all
    }
}

fn run(rules: &mut Rules, m: &Model, op: &Op) {
    match op {
        Op::Install { plugin, version, take } => rules.install(&id(*plugin), &version.openers(), *take),
        Op::Update { plugin, version } => {
            rules.update(&id(*plugin), &m.installed[*plugin].as_ref().unwrap().openers(), &version.openers())
        }
        Op::Choose { kind, plugin, opener: o } => rules.choose(kind, opener(*plugin, o), FilePlace::Overlay),
        Op::ChooseForAll { plugin } => rules.choose(ANY, opener(*plugin, "any"), FilePlace::Overlay),
        Op::ChooseOwn { kind, own } => rules.choose(kind.as_deref().unwrap_or(ANY), own.opener(), FilePlace::Overlay),
        Op::Uninstall { plugin, forget } => rules.uninstall(&id(*plugin), *forget),
        Op::Always { .. } | Op::Switch { .. } | Op::Crash { .. } => {}
    }
}

/// The type a file opens by, and with what.
fn holder(m: &Model, rules: &Rules, project: usize, (path, text, _): (&str, bool, &[&str])) -> Option<Rule> {
    let offers = m.offers(project);
    let (rule, _) = in_force(rules, May::all(&offers), path, text)?;
    (rule.kind != ANY).then(|| rule.clone())
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 1024, ..ProptestConfig::default() })]

    /// Installs, updates, choices, uninstalls and switches in any order: the list and the model name the same opener for
    /// every file in every project.
    #[test]
    fn the_latest_usable_rule_wins(ops in proptest::collection::vec(op(), 1..40)) {
        let (mut m, mut rules) = (Model::default(), Rules::default());
        for mut op in ops {
            // An install is of a plugin that is not there, an update of one that is.
            match &op {
                Op::Install { plugin, .. } if m.installed[*plugin].is_some() => continue,
                Op::Update { plugin, .. } | Op::Uninstall { plugin, .. } | Op::Choose { plugin, .. }
                | Op::ChooseForAll { plugin } if m.installed[*plugin].is_none() => continue,
                _ => {}
            }
            let mut always = None;
            if let Op::Always { file, project, plugin, opener: o } = op {
                let (path, text, kinds) = FILES[file];
                let offers = m.offers(project);
                let offered = candidates(&offers, path, text).into_iter().find(|c| c.as_opener() == opener(plugin, o));
                let Some(with) = offered else { continue };
                let kind = choice_kind(&rules, May::all(&offers), With::Offer(with), path, text).unwrap().to_lowercase();
                // It is for a kind of this file, and the opener shows every file of that kind.
                prop_assert!(kinds.contains(&kind.as_str()), "{} for {}", kind, path);
                let version = m.installed[plugin].as_ref().unwrap();
                let within = version.kinds.iter().any(|k| kind == k.to_lowercase() || k.starts_with('.') && kind.ends_with(k));
                prop_assert!(o == "any" || within, "{} opens no {}", o, kind);
                always = Some((project, file, opener(plugin, o)));
                op = Op::Choose { kind, plugin, opener: o };
            }
            let every = (0..PROJECTS).flat_map(|p| FILES.iter().map(move |f| (p, *f)));
            let held: Vec<_> = every.clone().map(|(p, f)| holder(&m, &rules, p, f)).collect();
            let before = rules.clone();
            run(&mut rules, &m, &op);
            m.run(&op);
            for ((project, file), had) in every.zip(held) {
                let offers = m.offers(project);
                for (command, system) in ASKED {
                    let got = pick(&rules, May { offers: &offers, command, system }, file.0, file.1);
                    let want = m.opens(project, file, (command, system));
                    prop_assert_eq!(got, want, "{} in {} after {:?}", file.0, project, &op);
                }
                // An update takes no file from anybody, by whatever kind. Only a choice the person made before of what
                // it can open again may count again.
                let (Op::Update { plugin, .. }, Some(had)) = (&op, had) else { continue };
                if !of(&had, &id(*plugin)) {
                    let now = holder(&m, &rules, project, file).expect("the one before is still there");
                    let again = now.by == By::Person && before.0.contains(&now);
                    prop_assert!(again || now == had, "{} by {:?}", file.0, op);
                }
            }
            if let Some((project, file, with)) = always {
                let (path, text, _) = FILES[file];
                prop_assert_eq!(pick(&rules, May::all(&m.offers(project)), path, text), (with, FilePlace::Overlay), "{}", path);
            }
            let choices = rules.0.iter().filter(|r| r.by == By::Person).map(|r| &r.kind);
            prop_assert_eq!(choices.clone().collect::<BTreeSet<_>>().len(), choices.count(), "one choice for a kind");
        }
    }
}

fn offer(plugin: &str, opener: OpenerDecl) -> Offer {
    Offer { plugin: PluginId(plugin.into()), opener }
}

#[test]
fn a_place_is_the_persons_else_the_openers() {
    let pics = decl("pic", &[".png"], Some("overlay"));
    let (mut rules, id) = (Rules::default(), PluginId("a.pics".into()));
    rules.install(&id, std::slice::from_ref(&pics), true);
    let offers = [offer("a.pics", pics)];
    assert_eq!(pick(&rules, May::plugins(&offers), "a.png", false), (offers[0].as_opener(), FilePlace::Overlay));
    rules.choose(".PNG", offers[0].as_opener(), FilePlace::Tab);
    assert_eq!(pick(&rules, May::plugins(&offers), "a.png", false), (offers[0].as_opener(), FilePlace::Tab));
}

/// An SVG is a picture and a text: both are offered, the one that names it first, and an ending comes only once.
#[test]
fn what_can_show_a_file_is_offered() {
    let offers = [
        offer("agentloft.editor", decl("editor", &["*"], None)),
        offer("agentloft.editor", decl("picture", &[".png", ".svg"], None)),
        offer("acme.docker", decl("docker", &["Dockerfile"], None)),
    ];
    let titles = |path: &str, text: bool| -> Vec<String> {
        candidates(&offers, path, text).into_iter().map(|o| o.opener.title.clone()).collect()
    };
    assert_eq!(titles("a/logo.SVG", true), ["picture", "editor"]);
    assert_eq!(titles("a/logo.png", false), ["picture"]);
    assert_eq!(titles("DOCKERFILE", true), ["docker", "editor"]);
    assert_eq!(titles("x.dockerfile", true), ["editor"], "a whole name is no ending");
    assert_eq!(titles("folder.svg/data", false), [""; 0], "only the file's own name counts");
}

/// A closer kind from an update takes no file from whoever has the wider one, until the plugin is installed anew or
/// chosen. It still goes before an editor of every text file.
#[test]
fn an_update_opens_only_what_nobody_names() {
    let of = |files: &[&str]| vec![decl("o", files, None)];
    let (a, b) = (PluginId("a.a".into()), PluginId("b.b".into()));
    let (old, new) = (of(&[".x"]), of(&[".x", ".d.ts", "package.json"]));
    let offers = [
        offer("a.a", of(&[".ts", ".json"]).remove(0)),
        offer("b.b", new[0].clone()),
        offer("e.e", decl("e", &["*"], None)),
    ];
    let opens = |rules: &Rules, on: &[Offer], path: &str| match pick(rules, May::plugins(on), path, true).0 {
        FileOpener::Plugin { plugin, .. } => plugin.0,
        other => panic!("{other:?}"),
    };
    let mut rules = Rules::default();
    rules.install(&b, &old, true);
    rules.install(&a, &of(&[".ts", ".json"]), true);
    rules.update(&b, &old, &new);
    assert_eq!(rules.brought(&b, &new), ["package.json", ".d.ts"]);
    for file in ["a.d.ts", "package.json"] {
        assert_eq!(opens(&rules, &offers, file), "a.a", "{file}");
        assert_eq!(opens(&rules, &offers[1..], file), "b.b", "{file}: a.a is off, and it goes before the editor");
    }
    // The person's choice for the wider kind holds against it too.
    let mut chosen = rules.clone();
    chosen.uninstall(&a, true);
    chosen.choose(".ts", offers[2].as_opener(), FilePlace::Tab);
    assert_eq!(opens(&chosen, &offers[1..], "a.d.ts"), "e.e");
    // Lifted by a choice, and by an install.
    let kind = choice_kind(&rules, May::plugins(&offers), With::Offer(&offers[1]), "a.d.ts", true).unwrap();
    let mut chosen = rules.clone();
    chosen.choose(&kind, offers[1].as_opener(), FilePlace::Tab);
    assert_eq!(opens(&chosen, &offers, "a.d.ts"), "b.b");
    rules.uninstall(&b, false);
    rules.install(&b, &new, true);
    assert_eq!(opens(&rules, &offers, "a.d.ts"), "b.b");
    assert!(rules.brought(&b, &new).is_empty());
}

/// An opener renamed, or another one that names the kind first now: the plugin keeps its files, with that one. Of what
/// one update brings, the closer kind counts.
#[test]
fn an_update_moves_a_kind_to_another_of_its_openers() {
    let id = PluginId("a.a".into());
    let versions = [
        vec![decl("old", &[".md"], None)],
        vec![decl("new", &[".md"], None)],
        vec![decl("first", &[".MD", ".d.ts"], None), decl("new", &[".md", ".ts"], None)],
    ];
    let mut rules = Rules::default();
    rules.install(&id, &versions[0], true);
    for (was, now, with) in [(0, 1, "new"), (1, 2, "first")] {
        rules.update(&id, &versions[was], &versions[now]);
        let offers: Vec<Offer> = versions[now].iter().map(|o| offer("a.a", o.clone())).collect();
        assert_eq!(
            pick(&rules, May::plugins(&offers), "a.md", true).0,
            FileOpener::Plugin { plugin: id.clone(), opener: with.into() }
        );
        assert_eq!(rules.0.iter().filter(|r| r.kind == ".md").map(|r| r.by).collect::<Vec<_>>(), [By::Plugin]);
        if now == 2 {
            for (file, with) in [("a.d.ts", 0), ("a.ts", 1)] {
                assert_eq!(pick(&rules, May::plugins(&offers), file, true).0, offers[with].as_opener(), "{file}");
            }
        }
    }
}

#[test]
fn a_choice_is_for_the_kind_that_counts() {
    let types = decl("types", &[".d.ts", "package.json"], None);
    let offers = [offer("a.types", types.clone()), offer("a.any", decl("any", &["*"], None))];
    let mut rules = Rules::default();
    let kind = |rules: &Rules, with: usize, path: &str| {
        choice_kind(rules, May::plugins(&offers), With::Offer(&offers[with]), path, true)
    };
    assert_eq!(kind(&rules, 1, "src/a.D.ts").as_deref(), Some(".ts"), "no rule yet: its ending");
    // One that shows only some .ts files is never the choice for all of them, whoever has them now.
    assert_eq!(kind(&rules, 0, "src/a.D.ts").as_deref(), Some(".D.ts"));
    rules.choose(".ts", offers[1].as_opener(), FilePlace::Tab);
    assert_eq!(kind(&rules, 0, "src/a.D.ts").as_deref(), Some(".D.ts"));
    assert_eq!(kind(&rules, 0, "package.json").as_deref(), Some("package.json"));
    assert_eq!(kind(&rules, 1, "package.json").as_deref(), Some(".json"));
    rules.install(&PluginId("a.types".into()), &[types], true);
    for (path, is) in [
        ("src/a.D.ts", Some(".D.ts")),
        ("a.ts", Some(".ts")),
        ("package.json", Some("package.json")),
        ("other.json", Some(".json")),
        ("Makefile", Some("Makefile")),
        (".gitignore", Some(".gitignore")),
        ("odd.", Some("odd.")),
        ("*", None),
    ] {
        assert_eq!(kind(&rules, 1, path).as_deref(), is, "{path}");
    }
}

/// The approval names what it takes over, the taken ones first and no line too long to read.
#[test]
fn an_install_says_what_it_takes_over() {
    let shell = decl("Shell", &[".sh", ".bash"], None);
    let editor = decl("Editor", &["*"], None);
    let offers = vec![offer("a.shell", shell.clone()), offer("agentloft.editor", editor)];
    let mut rules = Rules::default();
    rules.install(&PluginId("a.shell".into()), &[shell], true);
    rules.choose(".md", offers[1].as_opener(), FilePlace::Tab);
    let new = [decl("New", &[".pdf", ".md", "Justfile", ".sh", ".bash", "*"], None)];
    let on = |projects: &[&[Offer]]| -> Vec<Vec<Offer>> { projects.iter().map(|p| p.to_vec()).collect() };
    assert_eq!(
        takes(&rules, &on(&[&offers]), &offers, &new),
        [
            "Opens .md files, instead of Editor, your choice",
            "Opens .sh and .bash files, instead of Shell",
            "Opens .pdf and Justfile files, instead of Editor where they are text",
        ]
    );
    // On nowhere, only the person's choice is lost.
    assert_eq!(
        takes(&rules, &[], &offers, &new),
        ["Opens .md files, instead of Editor, your choice", "Opens .sh, .pdf, .bash and Justfile files"]
    );
    assert_eq!(takes(&rules, &on(&[&offers]), &offers, &[decl("General", &["*"], None)]), [""; 0]);

    // The holder is another in each project, whichever was installed last.
    let other = decl("Other", &[".sh"], None);
    rules.install(&PluginId("b.other".into()), std::slice::from_ref(&other), true);
    let second = [offer("b.other", other)];
    let all = [&offers[..], &second].concat();
    let sh = [decl("New", &[".sh"], None)];
    assert_eq!(takes(&rules, &on(&[&offers, &second]), &all, &sh), ["Opens .sh files, instead of Other, or Shell"]);
    assert_eq!(takes(&rules, &on(&[&offers]), &all, &sh), ["Opens .sh files, instead of Shell"]);

    // What an update brought gives way to an install of a wider kind.
    let types = [decl("Types", &[".d.ts"], None)];
    rules.update(&PluginId("c.types".into()), &[], &types);
    let typed = [offer("c.types", types[0].clone())];
    let ts = [decl("New", &[".ts"], None)];
    assert_eq!(takes(&rules, &on(&[&typed]), &typed, &ts), ["Opens .ts files, instead of Types"]);
}

/// However many and long the kinds are, the short ones and those the person chose for come first, on lines that end with
/// who had them.
#[test]
fn no_kind_is_hidden_behind_long_ones() {
    let editor = offer("agentloft.editor", decl(&"E".repeat(40), &["*"], None));
    let mut rules = Rules::default();
    rules.choose(".md", editor.as_opener(), FilePlace::Tab);
    let holders: Vec<Vec<Offer>> = (0..4)
        .map(|n| {
            let held = decl(&format!("{n}").repeat(40), &[".md"], None);
            rules.install(&PluginId(format!("a.{n}")), std::slice::from_ref(&held), true);
            vec![offer(&format!("a.{n}"), held)]
        })
        .collect();
    rules.choose(".md", editor.as_opener(), FilePlace::Tab);
    let projects =
        [holders, vec![vec![editor.clone()], vec![offer("a.x", decl(&"X".repeat(40), &["*"], None))]]].concat();
    let mut kinds: Vec<String> = (0..20).map(|n| format!(".{n:0>60}.md")).collect();
    kinds.push(".md".into());
    let kinds: Vec<&str> = kinds.iter().map(String::as_str).collect();
    let lines = takes(&rules, &projects, &[editor], &[decl("Many", &kinds, None)]);
    assert!(lines[0].starts_with("Opens .md ") && lines[0].contains(", your choice"), "{}", lines[0]);
    assert!(lines.iter().all(|line| line.chars().count() < 300 && line.contains(", your choice")), "{lines:?}");
    let few: Vec<String> = (0..10).map(|n| format!(".x{n}")).collect();
    let few: Vec<&str> = few.iter().map(String::as_str).collect();
    assert_eq!(takes(&rules, &[], &[], &[decl("Few", &few, None)]).len(), 2);
}

/// The person's command and the system's app are named in the approval as what they are.
#[test]
fn an_install_names_a_command_and_the_systems_app() {
    let editor = [offer("agentloft.editor", decl("Editor", &["*"], None))];
    let new = [decl("New", &[".sh", ".pdf", ".md"], None)];
    let mut rules = Rules::default();
    rules.choose(".sh", Has::Command.opener(), FilePlace::Tab);
    rules.choose(".pdf", Has::System.opener(), FilePlace::Tab);
    assert_eq!(
        takes(&rules, &[editor.to_vec()], &editor, &new),
        [
            "Opens .sh files, instead of nvim, your choice",
            "Opens .pdf files, instead of the system's app, your choice",
            "Opens .md files, instead of Editor where they are text",
        ]
    );
    rules.choose(ANY, Has::System.opener(), FilePlace::Tab);
    let last = takes(&rules, &[editor.to_vec()], &editor, &new).pop();
    assert_eq!(last.as_deref(), Some("Opens .md files, instead of the system's app"));
}

/// Settings: who has each kind, what the person chose, and what counts once that is taken back.
#[test]
fn a_kind_says_what_opens_it_and_what_is_below() {
    let docker = decl("Docker", &["Dockerfile"], Some("overlay"));
    let offers = [
        offer("agentloft.editor", decl("Editor", &["*"], None)),
        offer("a.docker", docker.clone()),
        offer("a.shell", decl("Shell", &[".sh"], None)),
    ];
    let mut rules = Rules::default();
    rules.install(&PluginId("a.docker".into()), &[docker], true);
    rules.install(&PluginId("a.off".into()), &[decl("Off", &[".x"], None)], true);
    rules.install(&PluginId("a.shell".into()), &[decl("Shell", &[".sh"], None)], true);
    rules.choose(".sh", Has::Command.opener(), FilePlace::Overlay);
    rules.choose(".y", opener(1, "gone"), FilePlace::Tab);
    let all = types(&rules, May::all(&offers));
    let said =
        |n: &Now| (n.kind.clone(), n.with.map(|w| w.title()), n.place, n.by, n.choice.is_some(), n.below.clone());
    let (editor, tab, over) = (Some("Editor".to_string()), FilePlace::Tab, FilePlace::Overlay);
    assert_eq!(
        all.iter().map(said).collect::<Vec<_>>(),
        [
            (".sh".into(), Some("nvim".into()), over, Some(By::Person), true, Some(offers[2].as_opener())),
            // The choice cannot be used: what is below it opens them, and it is still there to take back.
            (".y".into(), editor.clone(), tab, None, true, None),
            ("Dockerfile".into(), Some("Docker".into()), over, Some(By::Plugin), false, Some(offers[0].as_opener())),
        ]
    );
    assert_eq!(said(&now(&rules, May::all(&offers), ANY)), ("*".into(), editor, tab, None, false, None));
    rules.choose(ANY, Has::System.opener(), FilePlace::Tab);
    let others = now(&rules, May::all(&offers), ANY);
    assert_eq!(
        (others.with.map(|w| w.title()), others.below),
        (Some("System app".into()), Some(offers[0].as_opener()))
    );
    assert_eq!(commands(&rules), [&Has::Command.opener()]);
    for (kind, ok) in [
        (".sh", true),
        ("Makefile", true),
        (".d.ts", true),
        (".gitignore", true),
        (ANY, true),
        ("", false),
        (".", false),
        ("..", false),
        ("a/b", false),
        ("*.sh", false),
        (" .sh", false),
        ("a\nb", false),
    ] {
        assert_eq!(check_kind(kind).is_ok(), ok, "{kind:?}");
    }
}
