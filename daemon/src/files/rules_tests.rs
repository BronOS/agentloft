use std::collections::BTreeMap;

use proptest::prelude::*;

use super::*;

const PLUGINS: [&str; 3] = ["agentloft.edit", "acme.one", "acme.two"];
const PROJECTS: usize = 2;
const KINDS: [&str; 4] = [".ts", ".d.ts", "Dockerfile", ".png"];
/// A file, whether it is text, and its kinds in [`KINDS`] from the closest.
const FILES: [(&str, bool, &[usize]); 6] = [
    ("src/a.ts", true, &[0]),
    ("SRC/B.D.TS", true, &[1, 0]),
    ("deep/dockerfile", true, &[2]),
    ("a.png", false, &[3]),
    ("notes.txt", true, &[]),
    ("a.bin", false, &[]),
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

/// `own` names these kinds, `also` the same ones after it, `any` is a general editor.
fn openers(kinds: &[usize]) -> Vec<OpenerDecl> {
    let files: Vec<&str> = kinds.iter().map(|k| KINDS[*k]).collect();
    vec![decl("any", &["*"], None), decl("own", &files, None), decl("also", &files, None)]
}

fn opener(plugin: usize, opener: &str) -> FileOpener {
    FileOpener::Plugin { plugin: id(plugin), opener: opener.into() }
}

#[derive(Debug, Clone)]
enum Op {
    Install { plugin: usize, kinds: Vec<usize>, take: bool },
    Update { plugin: usize, kinds: Vec<usize> },
    Choose { kind: usize, plugin: usize, opener: &'static str },
    ChooseForAll { plugin: usize },
    Uninstall { plugin: usize, forget: bool },
    Switch { plugin: usize, project: usize, on: bool },
    Crash { plugin: usize, project: usize, down: bool },
}

fn op() -> impl Strategy<Value = Op> {
    let plugin = 0..PLUGINS.len();
    let kinds = || proptest::sample::subsequence((0..KINDS.len()).collect::<Vec<_>>(), 0..=KINDS.len());
    let named = proptest::sample::select(vec!["any", "own", "also"]);
    prop_oneof![
        3 => (plugin.clone(), kinds(), any::<bool>()).prop_map(|(plugin, kinds, take)| Op::Install { plugin, kinds, take }),
        3 => (plugin.clone(), kinds()).prop_map(|(plugin, kinds)| Op::Update { plugin, kinds }),
        3 => (0..KINDS.len(), plugin.clone(), named).prop_map(|(kind, plugin, opener)| Op::Choose { kind, plugin, opener }),
        1 => plugin.clone().prop_map(|plugin| Op::ChooseForAll { plugin }),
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

/// The plain model: every claim to a kind has a time. An install and a choice are now; what an update brings is before
/// everything there was. The latest claim that can be used has the file.
#[derive(Default)]
struct Model {
    installed: [Option<Vec<usize>>; 3],
    on: [[bool; PROJECTS]; 3],
    down: [[bool; PROJECTS]; 3],
    /// The kind (none: every file) and who claims it, to the time and the opener.
    claims: BTreeMap<(Option<usize>, Who), (i64, usize, &'static str)>,
    now: i64,
    before: i64,
}

impl Model {
    fn opens(&self, project: usize, file: (&str, bool, &[usize])) -> (FileOpener, FilePlace) {
        let (_, text, kinds) = file;
        let there = |p: usize| self.on[p][project] && !self.down[p][project];
        let can = |p: usize, opener: &str| {
            let Some(names) = self.installed[p].as_ref().filter(|_| there(p)) else { return false };
            if opener == "any" { text } else { kinds.iter().any(|k| names.contains(k)) }
        };
        for kind in kinds.iter().copied().map(Some).chain([None]) {
            let claims = self.claims.iter().filter(|((k, _), (_, p, opener))| *k == kind && can(*p, opener));
            if let Some(((_, who), (_, p, o))) = claims.max_by_key(|(_, (at, ..))| *at) {
                return (opener(*p, o), if *who == Who::Person { FilePlace::Overlay } else { FilePlace::Tab });
            }
        }
        // By plugin id, agentloft's own first.
        match [0, 1, 2].into_iter().find(|p| can(*p, "any")) {
            Some(p) => (opener(p, "any"), FilePlace::Tab),
            None => (FileOpener::Card, FilePlace::Tab),
        }
    }

    fn claim(&mut self, kind: Option<usize>, who: Who, plugin: usize, opener: &'static str) {
        self.now += 1;
        self.claims.insert((kind, who), (self.now, plugin, opener));
    }

    fn run(&mut self, op: &Op) {
        match op.clone() {
            Op::Install { plugin, kinds, take } => {
                self.claims.retain(|(_, who), (_, p, _)| *p != plugin || (take && *who == Who::Person));
                for kind in kinds.iter().filter(|_| take) {
                    self.claim(Some(*kind), Who::Plugin(plugin), plugin, "own");
                }
                self.installed[plugin] = Some(kinds);
                self.on[plugin] = [true; PROJECTS];
            }
            Op::Update { plugin, kinds } => {
                let was = self.installed[plugin].replace(kinds.clone()).unwrap();
                self.claims.retain(|(kind, who), _| *who != Who::Plugin(plugin) || kinds.contains(&kind.unwrap()));
                for kind in kinds.into_iter().filter(|k| !was.contains(k)) {
                    self.before -= 1;
                    self.claims.insert((Some(kind), Who::Plugin(plugin)), (self.before, plugin, "own"));
                }
            }
            Op::Choose { kind, plugin, opener } => self.claim(Some(kind), Who::Person, plugin, opener),
            Op::ChooseForAll { plugin } => self.claim(None, Who::Person, plugin, "any"),
            Op::Uninstall { plugin, forget } => {
                self.installed[plugin] = None;
                self.claims.retain(|(_, who), (_, p, _)| *p != plugin || (*who == Who::Person && !forget));
            }
            Op::Switch { plugin, project, on } => self.on[plugin][project] = on,
            Op::Crash { plugin, project, down } => self.down[plugin][project] = down,
        }
    }

    fn offers(&self, project: usize) -> Vec<Offer> {
        let mut all = Vec::new();
        for p in [1, 2, 0] {
            let there = self.on[p][project] && !self.down[p][project];
            let kinds = self.installed[p].as_ref().filter(|_| there);
            all.extend(kinds.into_iter().flat_map(|k| openers(k)).map(|opener| Offer { plugin: id(p), opener }));
        }
        all
    }
}

fn run(rules: &mut Rules, m: &Model, op: &Op) {
    match op {
        Op::Install { plugin, kinds, take } => rules.install(&id(*plugin), &openers(kinds), *take),
        Op::Update { plugin, kinds } => {
            rules.update(&id(*plugin), &openers(m.installed[*plugin].as_ref().unwrap()), &openers(kinds))
        }
        Op::Choose { kind, plugin, opener: o } => {
            rules.choose(KINDS[*kind], opener(*plugin, o), FilePlace::Overlay);
        }
        Op::ChooseForAll { plugin } => rules.choose(ANY, opener(*plugin, "any"), FilePlace::Overlay),
        Op::Uninstall { plugin, forget } => rules.uninstall(&id(*plugin), *forget),
        Op::Switch { .. } | Op::Crash { .. } => {}
    }
}

/// The type a file opens by, and with what.
fn holder(m: &Model, rules: &Rules, project: usize, (path, text, _): (&str, bool, &[usize])) -> Option<Rule> {
    let offers = m.offers(project);
    let (rule, _) = in_force(rules, &offers, path, text)?;
    (rule.kind != ANY).then(|| rule.clone())
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 1024, ..ProptestConfig::default() })]

    /// Installs, updates, choices, uninstalls and switches in any order: the list and the model name the same opener for
    /// every file in every project.
    #[test]
    fn the_latest_usable_rule_wins(ops in proptest::collection::vec(op(), 1..40)) {
        let (mut m, mut rules) = (Model::default(), Rules::default());
        for op in ops {
            // An install is of a plugin that is not there, an update of one that is.
            match &op {
                Op::Install { plugin, .. } if m.installed[*plugin].is_some() => continue,
                Op::Update { plugin, .. } | Op::Uninstall { plugin, .. } | Op::Choose { plugin, .. }
                | Op::ChooseForAll { plugin } if m.installed[*plugin].is_none() => continue,
                _ => {}
            }
            let opened = |m: &Model, rules: &Rules| -> Vec<(FileOpener, FilePlace)> {
                let every = (0..PROJECTS).flat_map(|p| FILES.iter().map(move |f| (p, f)));
                every.map(|(p, (path, text, _))| pick(rules, &m.offers(p), path, *text)).collect()
            };
            let every = (0..PROJECTS).flat_map(|p| FILES.iter().map(move |f| (p, *f)));
            let held: Vec<_> = every.map(|(p, f)| holder(&m, &rules, p, f)).collect();
            run(&mut rules, &m, &op);
            m.run(&op);
            let after = opened(&m, &rules);
            for (i, got) in after.iter().enumerate() {
                let (project, file) = (i / FILES.len(), FILES[i % FILES.len()]);
                prop_assert_eq!(got, &m.opens(project, file), "{} in {} after {:?}", file.0, project, &op);
                // Whoever has a type keeps it through another plugin's update. A closer type that nobody had is another
                // type (a new .d.ts counts before the .ts there was), and a choice of the person's may count again.
                let (Op::Update { plugin, .. }, Some(had)) = (&op, &held[i]) else { continue };
                if !matches!(&had.opener, FileOpener::Plugin { plugin: p, .. } if *p == id(*plugin)) {
                    let now = holder(&m, &rules, project, file).expect("the one before is still there");
                    let other = now.kind.len() > had.kind.len() || now.by == By::Person;
                    prop_assert!(other || now == *had, "{} by {:?}", file.0, op);
                }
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
    assert_eq!(pick(&rules, &offers, "a.png", false), (offers[0].as_opener(), FilePlace::Overlay));
    rules.choose(".PNG", offers[0].as_opener(), FilePlace::Tab);
    assert_eq!(pick(&rules, &offers, "a.png", false), (offers[0].as_opener(), FilePlace::Tab));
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

#[test]
fn a_choice_is_for_the_kind_that_counts() {
    let types = decl("types", &[".d.ts", "package.json"], None);
    let offers = [offer("a.types", types.clone())];
    let mut rules = Rules::default();
    let kind = |rules: &Rules, path: &str| choice_kind(rules, &offers, path, true);
    assert_eq!(kind(&rules, "src/a.D.ts").as_deref(), Some(".ts"), "no rule yet: its ending");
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
        assert_eq!(kind(&rules, path).as_deref(), is, "{path}");
    }
}

/// The approval names what it takes over, the taken ones first and no line too long to read.
#[test]
fn an_install_says_what_it_takes_over() {
    let shell = decl("Shell", &[".sh", ".bash"], None);
    let editor = decl("Editor", &["*"], None);
    let offers = [offer("a.shell", shell.clone()), offer("agentloft.editor", editor)];
    let mut rules = Rules::default();
    rules.install(&PluginId("a.shell".into()), &[shell], true);
    rules.choose(".md", offers[1].as_opener(), FilePlace::Tab);
    let new = decl("New", &[".pdf", ".md", "Justfile", ".sh", ".bash", "*"], None);
    assert_eq!(
        takes(&rules, &offers, &[new]),
        [
            "Opens .md files, instead of Editor, your choice",
            "Opens .sh and .bash files, instead of Shell",
            "Opens .pdf and Justfile files",
        ]
    );
    // One that is on nowhere has nothing to lose.
    assert_eq!(takes(&rules, &[], &[decl("New", &[".sh"], None)]), ["Opens .sh files"]);
    assert_eq!(takes(&rules, &offers, &[decl("General", &["*"], None)]), [""; 0]);
    let many: Vec<String> = (0..10).map(|n| format!(".x{n}")).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    assert_eq!(takes(&rules, &offers, &[decl("Many", &many, None)]).len(), 2);
}
