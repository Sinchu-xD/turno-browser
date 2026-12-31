# #1123 follow-ups, pending after 0.32.0

Written while main was frozen for 0.32.0. Ordered by what a reader would look for, not by PR.
The two approved branches (#1181 and #1183) merge first; this list is the work after them.

## Captcha behaviour and tests

- The per-type refusals at `geetest.ts:213` and `:242` have no test without the addon. The beta case that exists holds through `captchaLocal.geetest: "fallback"`, so it reaches the policy refusal; these two paths, which depend on the challenge type read from traffic, do not. Cover them where the addon is not needed, or move them to a lane that has it.
- `geetest.ts:267-278`, the first half of the slide case, is vacuous without the addon: it returns the addon refusal. Only the control after it carries the check.
- `REVIEW-1181-2` m2: the PR body and the test comment overstated the pairing between the beta case and the slide control. They use different settings, and only the control reaches a solver.
- `REVIEW-1181-2` m5 and the first review's m1, m2, m6 and m8: source comments that describe more than the code does, e.g. `src/captcha.ts:1112` says "the endpoint is refused", which `resolveSolver` does not check.
- `REVIEW-1147-5`: the GeeTest cases no required lane runs, and the beta assertions that cannot fail there.
- `REVIEW-1147-3` minors that did not fit the final batch.

## Wording

- `.changeset/captcha-refusal-wording.md:5`: "where before the reason was the same and the sentence around it was not" is hard to follow. It could say the message now reads "the captcha was not handed to a solver: <reason>".

## CI and release

- `REVIEW-1183-2` minors: the ones that did not fit the single-line batch.
- `REVIEW-1120-4` item 2: two copies of the glibc gate, now one script (`scripts/glibc-floor.mjs`), closed by #1183. Item 3, the floor in the log as well as the summary, is in the script too. Left open from that review: item 4 (CI measures x64 on `ubuntu-latest` while the release measures both arches on 24.04; a judgment call on pinning the runner) and item 5 (the wording around "that floor", partly fixed in #1183).
- `REVIEW-1120-4` minors the script does not cover: the RELEASING length nit, if it is still there.

## After the a0f778c8 pass (2026-12-31)

Done in this pass, and to be checked against main before a PR:
- The no-addon slide refusal moved after the traffic read (policy check first); tested with the twins off.
- REVIEW-1181-2 m2 and m3 by that move; m5/m8 comment in `captcha.ts` (solver build causes); changeset wording.
- REVIEW-1147-5 M3: the wrong constant name in the `policy.ts` comment (the refusal test exists).
- REVIEW-1147-3 M5: M8 stale comment, M9 test name, M7 already in main.
- REVIEW-1147-3 M1: settled as intended; the tests now pin "the count is every checkbox" (solver path only).
- REVIEW-1147-3 M6: the full-page answer no longer claims the page asks for one.

Left, with why:
- REVIEW-1147-3 M2 (all-disabled case): covered by main (`both.calls`, `linesBefore`); the reverse order is in place.
- REVIEW-1147-3 M3 (per-kind tests) and REVIEW-1147-5 (the two GeeTest cases no lane runs): CI changed after those reviews and #1187 routes now; re-check the shard plan before deciding.
- REVIEW-1147-3 M4 (format 21 numbers): main uses format 22 and tests it (`session-export.test.ts`); `settings.test.ts` has no bump test.
- REVIEW-1152 candidates, found in this pass: a policy-named checkbox on the click-only path (no pointer or non-full consent) answers, and a click-only run says "Widget: <kind> (the first of N)" while N counts only the checkboxes a solver may answer. Both user-reachable.
- REVIEW-1120-4 item 4: pin, or label, the x64 runner CI measures on; item 5 wording, if still there.
- REVIEW-1183-2 minors and REVIEW-1147-5 (the rest).
