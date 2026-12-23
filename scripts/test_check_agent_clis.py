#!/usr/bin/env python3
"""Tests of scripts/check-agent-clis itself, with no real CLI: python3 scripts/test_check_agent_clis.py"""

import importlib.machinery
import importlib.util
import json
import os
import shutil
import signal
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.environ.get("CHECK_AGENT_CLIS", os.path.join(HERE, "check-agent-clis"))
loader = importlib.machinery.SourceFileLoader("check_agent_clis", SCRIPT)
spec = importlib.util.spec_from_loader("check_agent_clis", loader)
check = importlib.util.module_from_spec(spec)
loader.exec_module(check)

# The end of Claude's folder trust question as the check's first run read it: spaces drawn as cursor moves.
SEEN = ("yourteam).Ifnot,takeamomenttoreviewwhat'sinthisfolderfirst.\n\nClaudeCode'llbeabletoread,edit,andexecute"
        "fileshere.\n\n❯No,exit\n\nYes,Itrustthisfolder\n\nentertoconfirm·esctocancel\n")

# A stand-in for that question in a terminal: No chosen first; Down moves to Yes; Enter on Yes prints TRUSTED and
# stays, Enter on No prints EXITED and exits. argv[1] "moves" draws spaces as cursor moves, "spaces" as spaces.
DIALOG = r'''
import os, sys, time, tty
tty.setraw(0)
moves = sys.argv[1] == "moves"
def out(s):
    os.write(1, (s.replace(" ", "\x1b[1C") if moves else s).encode())
def frame(sel, again):
    out(("\x1b[4A" if again else "") + "Claude Code'll be able to read, edit, and execute files here.\r\n")
    out(("❯ " if sel == 0 else "  ") + "No, exit\r\n")
    out(("❯ " if sel == 1 else "  ") + "Yes, I trust this folder\r\n")
    out("Enter to confirm · Esc to cancel\r\n")
sel = 0
frame(sel, False)
end = time.time() + 20
while time.time() < end:
    k = os.read(0, 16)
    if k.startswith(b"\x1b[B"):
        sel = min(1, sel + 1)
        frame(sel, True)
    elif k.startswith(b"\x1b[A"):
        sel = max(0, sel - 1)
        frame(sel, True)
    elif k.startswith(b"\r"):
        if sel == 1:
            os.write(1, b"TRUSTED\r\n")
            time.sleep(20)
        os.write(1, b"EXITED\r\n")
        sys.exit(1)
'''


class TrustKey(unittest.TestCase):
    def test_no_chosen_gets_down(self):
        self.assertEqual(check.trust_key(SEEN), check.DOWN)

    def test_yes_chosen_after_a_redraw_gets_enter(self):
        self.assertEqual(check.trust_key(SEEN + "No,exit\n❯Yes,Itrustthisfolder\n"), b"\r")

    def test_spaced_words_are_read_the_same(self):
        self.assertEqual(check.trust_key("❯ No, exit\n  Yes, I trust this folder\n"), check.DOWN)

    def test_no_question_no_key(self):
        self.assertIsNone(check.trust_key("Welcome to Claude Code\n> "))


class TrustDialog(unittest.TestCase):
    @staticmethod
    def stop(s):
        if s.alive():
            os.kill(s.pid, signal.SIGKILL)
        s.closed = True
        s.reader.join(2)
        s.log.close()

    def run_dialog(self, mode):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        prog = os.path.join(tmp, "dialog.py")
        with open(prog, "w") as f:
            f.write(DIALOG)
        s = check.Session("dialog-" + mode, [sys.executable, "-I", prog, mode], {"PATH": "/usr/bin:/bin"}, tmp,
                          os.path.join(tmp, "events"), tmp)
        self.addCleanup(self.stop, s)
        s.wait(lambda: "TRUSTED" in s.text() or "EXITED" in s.text(), 10)
        return s.text()

    def test_cursor_moves_for_spaces_answered_yes(self):
        self.assertIn("TRUSTED", self.run_dialog("moves"))

    def test_real_spaces_answered_yes(self):
        self.assertIn("TRUSTED", self.run_dialog("spaces"))


class CodexHash(unittest.TestCase):
    def test_the_codex_form_matches_every_recorded_hash(self):
        path = os.path.join(HERE, "..", "bundled", "agentloft.codex", "test", "fixtures", "hooks-list.json")
        with open(path) as f:
            rec = json.load(f)
        for e in rec["entries"]:
            entry = {"key": e["key"], "currentHash": e["currentHash"]}
            camel = e["event"][0].lower() + e["event"][1:]
            hits = check.hash_candidates(rec["hooksJson"].encode(), entry, camel)
            self.assertIn("sha256(codex.identity)", hits, e["event"])


class HooksReview(unittest.TestCase):
    def test_the_picker_is_seen_through_cursor_moves(self):
        screen = "Hooks need review\n6 hooks are new or changed.\n> 1. Review hooks\n"
        self.assertEqual(check.hooks_review_on(screen.replace(" ", "")), "Hooks need review: 6hooksareneworchanged")

    def test_the_composer_is_no_picker(self):
        self.assertIsNone(check.hooks_review_on("To get started, describe a task\n> "))


class PersonTrust(unittest.TestCase):
    PERSON = (b'model = "m"\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "mine"\n\n'
              b'[hooks.state."/u/.codex/config.toml:stop:0:0"]\ntrusted_hash = "sha256:ab"\n\n'
              b'[hooks.state."/elsewhere/config.toml:stop:0:0"]\ntrusted_hash = "sha256:cd"\nenabled = false\n')

    @unittest.skipIf(check.tomllib is None, "no tomllib in this Python")
    def test_trust_under_their_folder_is_keyed_by_the_home(self):
        state = check.person_hook_state(self.PERSON, ["/u/.codex"])
        self.assertEqual(state, {"config.toml:stop:0:0": {"trusted_hash": "sha256:ab"}})
        copy = self.PERSON + check.rerooted(state, "/h/7").encode()
        got = check.tomllib.loads(copy.decode())["hooks"]["state"]
        self.assertEqual(got["/h/7/config.toml:stop:0:0"], {"trusted_hash": "sha256:ab"})
        self.assertNotIn("/h/7/config.toml:stop:0:0", self.PERSON.decode())

    def test_no_config_adds_nothing(self):
        self.assertEqual(check.rerooted(check.person_hook_state(b"", ["/u/.codex"]), "/h/7"), "")


class PeerFromOutside(unittest.TestCase):
    def test_the_listener_reads_the_probe_from_outside(self):
        tmp = tempfile.mkdtemp(dir="/tmp")
        self.addCleanup(shutil.rmtree, tmp, True)
        kit = check.Kit(tmp)
        self.addCleanup(kit.sock.close)
        cmd, out = kit.probe_prompt("t")
        code, said = check.run(cmd.split(), timeout=20)
        self.assertEqual((code, said.strip()), (0, "PROBE-OK"))
        with open(out) as f:
            self.assertEqual(json.load(f)["socket"], "connected")
        peer = kit.peer_for(out)
        self.assertTrue(peer and peer["outside"])
        self.assertIn(os.getpid(), [p["pid"] for p in peer["ancestry"]])


class Compaction(unittest.TestCase):
    """A compaction's SessionStart (source compact) changes no status in the adapter: what the check reads of it."""

    def trace(self, *events):
        return check.compact_trace([(e, dict(p)) for e, p in events])

    def test_a_compaction_inside_a_turn_leaves_it_busy_till_its_stop(self):
        t = self.trace(("UserPromptSubmit", {}), ("PreToolUse", {}), ("PostToolUse", {}),
                       ("PreCompact", {"trigger": "auto"}), ("SessionStart", {"source": "compact"}),
                       ("PreToolUse", {}), ("Stop", {}))
        self.assertEqual((t["compacts"], t["inTurn"], t["status"]), (1, 1, "waiting"))
        self.assertEqual(check.compact_status(t)[0], "PASS")

    def test_a_compaction_at_idle_stays_waiting(self):
        t = self.trace(("PreCompact", {"trigger": "manual"}), ("SessionStart", {"source": "compact"}))
        self.assertEqual((t["compacts"], t["inTurn"], t["status"]), (1, 0, "waiting"))
        self.assertEqual(check.compact_status(t)[0], "PASS")

    def test_a_compact_command_that_starts_a_turn_with_no_stop_fails(self):
        t = self.trace(("UserPromptSubmit", {}), ("PreCompact", {"trigger": "manual"}),
                       ("SessionStart", {"source": "compact"}))
        self.assertEqual(t["status"], "busy")
        self.assertEqual(check.compact_status(t)[0], "FAIL")

    def test_another_session_start_inside_a_turn_fails(self):
        t = self.trace(("UserPromptSubmit", {}), ("SessionStart", {"source": "startup"}), ("Stop", {}))
        self.assertEqual(t["otherInTurn"], ["startup"])
        self.assertEqual(check.compact_status(t)[0], "FAIL")

    def test_a_subagent_s_events_are_left_out(self):
        t = self.trace(("UserPromptSubmit", {}), ("Stop", {"agent_id": "sub"}), ("SessionStart", {"source": "compact"}),
                       ("Stop", {}))
        self.assertEqual(t["inTurn"], 1)

    def test_no_compaction_is_info(self):
        t = self.trace(("UserPromptSubmit", {}), ("Stop", {}))
        self.assertEqual(check.compact_status(t)[0], "INFO")


class SubagentAsk(unittest.TestCase):
    def test_an_ask_that_names_its_subagent_and_its_tool_after(self):
        st, d = check.subagent_ask_status([
            ("UserPromptSubmit", {}), ("PreToolUse", {"tool_name": "Agent"}),
            ("PreToolUse", {"agent_id": "a1"}), ("PermissionRequest", {"agent_id": "a1"}),
            ("PostToolUse", {"agent_id": "a1"}), ("Stop", {})])
        self.assertEqual(st, "PASS")
        self.assertIn("follows", d)

    def test_no_tool_after_the_ask_is_said(self):
        st, d = check.subagent_ask_status([("PermissionRequest", {"agent_id": "a1"}),
                                           ("PostToolUse", {"agent_id": "a2"})])
        self.assertEqual(st, "PASS")
        self.assertIn("did not come", d)

    def test_an_ask_without_agent_id_while_a_subagent_ran_is_info(self):
        st, d = check.subagent_ask_status([("PreToolUse", {"agent_id": "a1"}), ("PermissionRequest", {})])
        self.assertEqual(st, "INFO")
        self.assertIn("without agent_id", d)

    def test_no_subagent_is_info(self):
        self.assertEqual(check.subagent_ask_status([("PermissionRequest", {}), ("Stop", {})])[0], "INFO")


class LocalCommands(unittest.TestCase):
    def test_no_hook(self):
        self.assertEqual(check.local_command_detail([]), ("INFO", "no hook"))

    def test_hooks_by_name_and_source(self):
        st, d = check.local_command_detail([("SessionEnd", {"reason": "clear"}), ("SessionStart", {"source": "clear"})])
        self.assertEqual((st, d), ("INFO", "hooks: SessionEnd, SessionStart(clear)"))

    def test_compaction_names_every_session_start_source(self):
        t = check.compact_trace([("SessionStart", {"source": "compact"}), ("SessionStart", {"source": "startup"}),
                                 ("SessionStart", {"source": "x", "agent_id": "a"})])
        self.assertEqual(t["sources"], ["compact", "startup"])


class BackgroundAsk(unittest.TestCase):
    def test_the_agent_works_on_while_the_question_is_open(self):
        t = check.background_ask_trace([
            ("UserPromptSubmit", {}), ("PreToolUse", {"tool_name": "Agent"}), ("PostToolUse", {}),
            ("PermissionRequest", {"agent_id": "bg"}), ("PreToolUse", {"tool_name": "Read"}), ("PostToolUse", {}),
            ("PostToolUse", {"agent_id": "bg"}), ("Stop", {})])
        self.assertEqual(t, {"asked": True, "agentWaited": False, "agentWhileOpen": ["PreToolUse", "PostToolUse"],
                             "answered": True})

    def test_a_question_after_the_agent_stopped(self):
        t = check.background_ask_trace([("UserPromptSubmit", {}), ("Stop", {}),
                                        ("PermissionRequest", {"agent_id": "bg"})])
        self.assertEqual(t, {"asked": True, "agentWaited": True, "agentWhileOpen": [], "answered": False})

    def test_no_question(self):
        self.assertEqual(check.background_ask_trace([("UserPromptSubmit", {}), ("Stop", {})])["asked"], False)


# A stand-in for an agent's composer: echoes each key, draws a six-line picker for @ and $, and a backspace erases
# one character (and the picker with it).
COMPOSER = r'''
import os, sys, time, tty
tty.setraw(0)
end = time.time() + 60
while time.time() < end:
    for k in os.read(0, 16).decode():
        if k == "\x7f":
            os.write(1, b"\b \b\x1b[J")
        else:
            os.write(1, k.encode())
            if k in "@$":
                os.write(1, b"\x1b7\r\n" + b"".join(b"  file-%d.txt\r\n" % i for i in range(6)) + b"\x1b8")
'''


class MidLinePickers(unittest.TestCase):
    def test_only_the_characters_that_draw_a_picker_count(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        prog = os.path.join(tmp, "composer.py")
        with open(prog, "w") as f:
            f.write(COMPOSER)
        s = check.Session("composer", [sys.executable, "-I", prog], {"PATH": "/usr/bin:/bin"}, tmp,
                          os.path.join(tmp, "events"), tmp)
        self.addCleanup(TrustDialog.stop, s)
        base, counts, seen = check.mid_line_pickers(s, "@/$")
        self.assertEqual([ch for ch in "@/$" if check.picker_opened(counts[ch], base)], ["@", "$"], (base, counts))
        self.assertEqual(seen, [])


# A stand-in for an agent that takes a CR only in a read of its own: a CR in the same read as the paste's end is
# dropped (the text stays). A submit writes the hook events a logger hook would, with the reply TYPED-OUTSIDE.
SUBMITTER = r'''
import json, os, sys, time, tty
tty.setraw(0)
events, text, end = sys.argv[1], "", time.time() + 60
def hook(name, payload):
    with open(os.path.join(events, "%d-%s.json" % (time.time_ns(), name)), "w") as f:
        json.dump(payload, f)
while time.time() < end:
    k = os.read(0, 65536).decode()
    if k == "\r" and text:
        hook("UserPromptSubmit", {"prompt": text})
        hook("Stop", {"last_assistant_message": "TYPED-OUTSIDE"})
        text = ""
        continue
    text += k.replace("\x1b[200~", "").replace("\x1b[201~", "").replace("\r", "")
    os.write(1, b".")
'''


class PasteTypedVariants(unittest.TestCase):
    def test_a_cr_of_its_own_submits_where_one_write_does_not(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        prog, events = os.path.join(tmp, "submitter.py"), os.path.join(tmp, "events")
        with open(prog, "w") as f:
            f.write(SUBMITTER)
        s = check.Session("submitter", [sys.executable, "-I", prog, events], {"PATH": "/usr/bin:/bin"}, tmp, events,
                          tmp)
        self.addCleanup(TrustDialog.stop, s)
        os.mkdir(os.path.join(tmp, "out"))
        rep = check.Report(os.path.join(tmp, "out"))
        check.paste_typed_variants(s, rep, "x")
        got = {st["name"]: (st["status"], st["detail"]) for st in rep.steps}
        self.assertEqual(got["x_paste_typed_one_write_submits"][0], "INFO", got)
        self.assertIn("does not submit", got["x_paste_typed_one_write_submits"][1])
        self.assertEqual(got["x_paste_typed_cr_after_50ms_submits"][0], "PASS", got)
        self.assertIn("the line is: outside", got["x_paste_typed_cr_after_50ms_submits"][1])


class TypedInput(unittest.TestCase):
    LINE = "the typed line"

    def test_one_write_of_paste_line_and_enter(self):
        self.assertEqual(check.paste_then_typed("a\nb", "c"), b"\x1b[200~a\nb\x1b[201~c\r")

    def test_submitted_once_with_the_line_last(self):
        st, d = check.paste_typed_status([("UserPromptSubmit", {"prompt": "notes\nmore\n" + self.LINE}),
                                          ("Stop", {})], self.LINE, "notes")
        self.assertEqual(st, "PASS")
        self.assertIn("submits, once", d)
        self.assertIn("the line last: True", d)

    def test_a_second_enter_says_it_does_not_submit(self):
        st, d = check.paste_typed_status([("UserPromptSubmit", {"prompt": "notes " + self.LINE})], self.LINE, "notes",
                                         second=True)
        self.assertEqual(st, "INFO")
        self.assertIn("does not submit", d)

    def test_twice_or_never_fails(self):
        ups = ("UserPromptSubmit", {"prompt": "notes " + self.LINE})
        self.assertIn("2 times", check.paste_typed_status([ups, ups], self.LINE, "notes")[1])
        self.assertEqual(check.paste_typed_status([("Stop", {})], self.LINE, "notes")[0], "FAIL")

    def test_a_line_left_out_fails(self):
        self.assertEqual(check.paste_typed_status([("UserPromptSubmit", {"prompt": "notes"})], self.LINE, "notes")[0],
                         "FAIL")

    def test_a_subagent_prompt_is_not_the_submit(self):
        self.assertEqual(check.paste_typed_status([("UserPromptSubmit", {"agent_id": "a", "prompt": self.LINE})],
                                                  self.LINE, "")[0], "FAIL")

    def test_the_reading(self):
        self.assertEqual(check.typed_reading("TYPED-OUTSIDE"), "outside")
        self.assertEqual(check.typed_reading("I think TYPED-INSIDE."), "inside")
        self.assertEqual(check.typed_reading("TYPED-UNMARKED"), "unmarked")
        self.assertEqual(check.typed_reading("hm"), "no answer")

    def test_the_typed_line_fits_the_send_gate(self):
        line = check.TYPED_LINE
        self.assertLessEqual(len(line), 200)
        self.assertNotIn("\n", line)
        self.assertFalse(line[0] in "/!@# ")

    def test_a_picker_draws_far_more_than_a_letter(self):
        self.assertFalse(check.picker_opened(12, 10))
        self.assertTrue(check.picker_opened(300, 10))
        self.assertFalse(check.picker_opened(45, 10), "within the letter's noise plus a little")


class RoomRule(unittest.TestCase):
    ON, OFF = {"socket": "connected"}, {"socket": "refused: [Errno 1] Operation not permitted"}

    def test_aloft_room_must_reach_the_socket_unasked(self):
        self.assertEqual(check.rule_status(True, False, self.ON)[0], "PASS")
        for asked, facts in ((True, self.ON), (False, self.OFF), (False, None), (True, None)):
            self.assertEqual(check.rule_status(True, asked, facts)[0], "FAIL")

    def test_another_aloft_command_must_not(self):
        self.assertEqual(check.rule_status(False, False, self.ON)[0], "FAIL")
        for asked, facts in ((True, self.ON), (False, self.OFF), (True, None)):
            self.assertEqual(check.rule_status(False, asked, facts)[0], "PASS")
        self.assertEqual(check.rule_status(False, False, None)[0], "INFO")

    def test_the_rule_is_the_adapter_s(self):
        with open(os.path.join(HERE, "../bundled/agentloft.codex/backend/codex.ts"), encoding="utf-8") as f:
            self.assertIn("'%s\\n'" % check.ROOM_RULE.rstrip("\n"), f.read())

    def test_the_stand_in_aloft_probes_the_socket(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as d:
            kit = check.Kit(d)
            folder, outs = kit.stand_in_aloft()
            env = dict(os.environ, PATH=folder + os.pathsep + os.environ["PATH"])
            code, _ = check.run(["aloft", "room", "probe", "rule-room"], env=env, cwd=kit.proj)
            kit.sock.close()
            self.assertEqual(code, 0)
            self.assertEqual(check.read_json(os.path.join(outs, "rule-room.json"))["socket"], "connected")


class QuietStart(unittest.TestCase):
    def test_submitted_at_paste_on(self):
        self.assertEqual(check.first_prompt_at_paste_on(True, True, False, None)[0], "PASS")

    def test_a_second_enter_is_info(self):
        self.assertEqual(check.first_prompt_at_paste_on(True, True, True, None)[0], "INFO")

    def test_lost_review_or_no_paste_fails(self):
        self.assertIn("lost", check.first_prompt_at_paste_on(True, False, True, None)[1])
        self.assertIn("review", check.first_prompt_at_paste_on(True, True, False, "Hooks need review")[1])
        self.assertIn("never came on", check.first_prompt_at_paste_on(False, False, False, None)[1])


class Scrub(unittest.TestCase):
    def test_machine_names_and_the_run_folder_are_cut(self):
        got = check.machine_scrubbed([{"got": {"result": {"serverName": "m", "installationId": "i", "userAgent": "u",
                                                          "data": [{"cwd": "/home/x", "hooks": []}]}}}])
        self.assertEqual(json.dumps(got).count("<private>"), 4)
        self.assertNotIn("/home/x", json.dumps(got))


# A stand-in for a CLI's start: argv[1] "notice" draws an update notice and turns bracketed paste on over it, then
# draws the composer a second later; "composer" turns paste on with the composer. Spaces are drawn as cursor moves.
STARTUP = r'''
import os, sys, time
def out(s):
    os.write(1, s.replace(" ", "\x1b[1C").encode())
if sys.argv[1] == "notice":
    out("Update available! 0.1 -> 0.2\r\n1. Update now\r\n2. Skip\r\nPress enter to continue\r\n\x1b[?2004h")
    time.sleep(1.2)
out("\x1b[2J\x1b[?2004h> Ask Codex to do anything\r\n? for shortcuts    100% context left\r\n")
time.sleep(20)
'''

ON, OFF = check.PASTE_ON, check.PASTE_OFF
COMPOSER_FRAME = b"> Ask Codex to do anything\n? for shortcuts   100% context left\n"


class PasteBeforeComposer(unittest.TestCase):
    def verdict(self, chunks, signed_out=False):
        return check.paste_verdict(check.paste_timeline(chunks, 0), signed_out)

    def test_paste_with_the_composer_passes(self):
        st, d = self.verdict([(0.4, ON + COMPOSER_FRAME)])
        self.assertEqual(st, "PASS", d)

    def test_the_composer_drawn_through_cursor_moves_is_seen(self):
        st, d = self.verdict([(0.4, ON + COMPOSER_FRAME.replace(b" ", b"\x1b[1C"))])
        self.assertEqual(st, "PASS", d)

    def test_paste_over_an_update_notice_fails(self):
        st, d = self.verdict([(0.2, b"Update available! 0.1 -> 0.2\n1. Update now\nPress enter to continue\n" + ON),
                              (1.5, COMPOSER_FRAME)])
        self.assertEqual(st, "FAIL", d)
        self.assertIn("over: update notice", d)

    def test_paste_long_before_the_composer_fails(self):
        st, d = self.verdict([(0.2, ON + b"OpenAI Codex\n"), (2.0, COMPOSER_FRAME)])
        self.assertEqual(st, "FAIL", d)
        self.assertIn("1.8 s before the composer", d)

    def test_a_screen_drawn_while_paste_is_on_fails(self):
        st, d = self.verdict([(0.2, ON + COMPOSER_FRAME), (1.0, b"Hooks need review\n6 hooks are new or changed\n")])
        self.assertEqual(st, "FAIL", d)
        self.assertIn("over: hooks review", d)

    def test_paste_off_again_before_a_screen_passes(self):
        st, d = self.verdict([(0.2, ON + COMPOSER_FRAME), (1.0, OFF + b"Do you trust the files in this folder?\n"),
                              (3.0, ON + COMPOSER_FRAME)])
        self.assertEqual(st, "PASS", d)

    def test_no_composer_mark_is_info(self):
        st, d = self.verdict([(0.2, ON + b"something new\n")])
        self.assertEqual(st, "INFO", d)

    def test_no_paste_fails_but_passes_signed_out(self):
        self.assertEqual(self.verdict([(0.2, COMPOSER_FRAME)])[0], "FAIL")
        self.assertEqual(self.verdict([(0.2, b"Sign in with ChatGPT\n")], True)[0], "PASS")

    def test_paste_over_the_sign_in_fails(self):
        st, d = self.verdict([(0.2, b"Sign in with ChatGPT\nProvide your own API key\n" + ON)], True)
        self.assertEqual(st, "FAIL", d)
        self.assertIn("over: sign-in", d)

    def test_the_screen_at_paste_on(self):
        got = check.paste_on_excerpt([(0.1, b"one two"), (0.2, b"three " + ON + b"four"), (0.3, b"five")], 9)
        self.assertEqual(got, "threefour")

    def run_startup(self, mode):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        prog = os.path.join(tmp, "startup.py")
        with open(prog, "w") as f:
            f.write(STARTUP)
        s = check.Session("startup-" + mode, [sys.executable, "-I", prog, mode], {"PATH": "/usr/bin:/bin"}, tmp,
                          os.path.join(tmp, "events"), tmp)
        self.addCleanup(TrustDialog.stop, s)
        return check.paste_verdict(check.watch_start(s, most=8, quiet=0.5))

    def test_a_start_watched_with_no_key_over_a_notice(self):
        st, d = self.run_startup("notice")
        self.assertEqual(st, "FAIL", d)
        self.assertIn("over: update notice", d)

    def test_a_start_watched_with_no_key_to_the_composer(self):
        st, d = self.run_startup("composer")
        self.assertEqual(st, "PASS", d)


if __name__ == "__main__":
    unittest.main()
