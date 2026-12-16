---
worth: later
where: client/src/settings/
added: 2026-12-16
---
# three places where Settings looks different from the mock-ups

QA compared the built pages with `docs/ux/screens/` at 1440x900 in Step 3.1:
- Devices and guests shows absolute dates ("paired Dec 15, 2026", "since …"); the mock-up shows relative ones
  ("seen 2 h ago").
- A guest row has a plain dot where the mock-up has the guest's initial in a round avatar.
- The theme cards draw their preview as bars, not the mock-up's chips, and the default theme is "Hearth", not
  "Hearth · default".
Nothing is missing and nothing acts differently; fix with the next Settings change. Left over from Step 3.1 (QA, run
011).
