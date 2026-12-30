# 0030. Installs: staged then approved, pinned to a commit; the index is a JSON file in a git repo

Status: accepted (2026-12-17, Step 3.3 design). Adds to
foundations §5.

## Context
Foundations named three sources (a git tag with its commit checked, a static marketplace index, a linked folder for
development) and an approval in plain words. v1's rules for them are kept (v1-invariants §7): an index is untrusted
input, a tag can move, a reserved id loads only from the bundled root. Open were the steps, who may do what, where the
index lives, and what uninstall removes.

## Decision
- **Two steps.** Staging a source answers the manifest, the permissions as data, the `sdk` verdict and the diff
  against the installed version; approving a stage installs it. An approval binds to the manifest's hash and the
  source (repo, tag, commit): anything changed since means staging again.
- **The words are the daemon's.** The permissions are generated from the stored capabilities, in one order: what runs
  as the person first (`run`, and `terminals.open` with it), then write access, then net, then the rest. An
  update lists only what is new. The client draws them and never rewrites them.
- **Git tag.** `https://` only; `git` runs argv-only into a staging folder with no hooks, submodules, filters or
  prompts, under caps (60 s, 50 MiB, 5,000 files), and the tree may hold no link leaving it. The tag's commit must
  equal the pin; for a URL typed by hand the commit shown becomes the pin. An id stays bound to its first repo; a
  downgrade needs the person's pick.
- **Linked folder** (development): read in place, only from the trusted device or the local shell, never by an agent
  or a guest. The folder is read again at each start and Restart; if its approval words gain any line, the old
  manifest and the old grants stay in force until the person approves. A backend may read its package folder, so
  linking refuses the home folder, any folder that holds it or the daemon's data folder, and the data folder itself
  with everything in it.
- **Who approves.** Any owner device may approve an install from git or the index; a linked folder only the trusted
  device or the local shell. From a desktop window, approving an install also needs the system's own dialog, worded by
  the app's main process from its own read of the staged plugin, never from the page (as ADR 0023 does for pairing and
  invites). Linking only stages: nothing runs and nothing is granted until the approval. A stage belongs to the owner
  device that made it and other owner devices do not see it; the local shell may read and act on any device's stage,
  which is how the main process reads one for that dialog.
- **On per project.** A plugin is turned on project by project. "On in every project" covers the projects that
  exist; a new project starts with no plugin on, so its files are not handed to plugins without a person's action. A
  plugin on in no project does not run.
- **The index** is a JSON file in a git repo, fetched the way a plugin is, and untrusted: approval reads the
  manifest of the fetched commit, never the index's claims. `{ version: 1, plugins: [...], revoked: [...] }`, at
  most 1 MiB and 2,000 entries. Entries the daemon cannot run are hidden (ADR 0015). It is refreshed when Discover
  opens and daily while an owner's client is connected, so a revocation stops a plugin without anyone opening
  Discover. The default index is a public git repo, its address a setting only an owner may change.
- **Revocation:** a revoked plugin is stopped and the person is told why.
- **What is newer:** at each read of the index the daemon compares it with what is installed, and says a newer version
  that comes from the plugin's own repository (Settings › Plugins, its badge, "Check for updates"). The index names only
  the version: what is new is read from the plugin's manifest once the person presses Update…, and nothing changes
  before they approve.
- **Updates:** a widening (hosts, folders, programs, rights, service links, guest awareness) asks again and the old
  version runs until it is approved; a narrowing applies at once.
- **Uninstall** removes the package, grants, enablement, picks and settings. Storage, the data folder, secrets and the
  sign-ins the daemon keeps for it stay unless the person ticks "Also delete its data and sign-ins". With them stays
  the record of the id's first source, so a later install of the same id from another source is told so before it may
  read them; ticking the box forgets the id altogether. The data that stays or goes includes the plugin's log and its
  backends' own local storage (Deno's `localStorage`), for every project; the log's last line says the plugin was
  uninstalled.
- **On disk:** `<data>/plugins/packages/<id>/<version>-<commit>/` (never changed after install), `data/<id>/`,
  `logs/`, `staging/`. The flags and grants of a running plugin come from the stored approval, never from the
  manifest on disk (ADR 0026).

## Alternatives
- **One step, install then ask** (not chosen): the code would be on disk and parsed as installed before a yes.
- **A registry service** (not chosen): a server to run and trust; a git repo has history, review and a commit to pin.
- **A signed index now** (not chosen): approval never trusts the index's claims, so a forged index can hide or
  offer entries but cannot change what is approved; signing is a backlog item before agentloft goes public.
- **Uninstall deletes everything** (not chosen): a reinstall after a mistake would lose mail sign-ins and notes.

## Consequences
An install is reproducible from (repo, commit). The daemon runs `git` for the person, with the limits above. Data
can outlive its plugin, so a new source of the same id is named to the person before it reads any. Foundations §5.
