---
name: preflight
description: Use in the first session on a fresh clone or a new machine, before /kickoff or /adopt, and again whenever skills or hooks seem not to be loading. It records this machine's details where they stay on this machine and checks that this checkout's skills, hooks and packs are the ones actually in effect.
disable-model-invocation: true
---

# Preflight

Per-machine setup. You are done when this machine's details are recorded in `CLAUDE.local.md`, which git ignores, and the user has a short report saying whether the project's skills, hooks and packs are in place, with anything that needs their action named.

Preflight records one thing: this machine's details, in a file that stays on this machine. Everything else is a check you report on. Do not repair a broken install here, because a missing skill or hook script means the clone or the install is incomplete, and recreating files by hand hides that.

## Machine details

Run the tool and report what it prints:

```bash
node _dev/tools/machine-details.mjs --agent "<what you are, for example Claude Code>"
```

It reads the operating system and shell from the machine, and writes them with the agent name and today's date into a marked block in `CLAUDE.local.md` at the project root. Claude Code loads that file alongside `CLAUDE.md`. Before writing, the tool makes sure git ignores the file, adding it to this clone's own exclude list if it has to, and it leaves anything else in the file alone. In a linked worktree it also writes the block to the main checkout's `CLAUDE.local.md`, because a git-ignored file does not follow into a new worktree.

Never write machine details into `CLAUDE.md`, by hand or otherwise. That file is committed and shared, so one machine's details there are overwritten by whoever runs preflight next, and until then they tell every other machine something false, such as an operating system that only one collaborator uses.

- If `CLAUDE.md` still has an Environment section holding one machine's details from an earlier version of this skill, the tool replaces them with a one-line pointer that reads the same on every machine, and prints the lines it took out. Show the user those lines: one that every machine needs (a note about production, say) belongs elsewhere in `CLAUDE.md`. Tell the user to commit that change once.
- If the tool says the section holds lines it does not recognise, leave the section alone and show the user what is there.
- If the tool refuses, because `CLAUDE.local.md` is committed or cannot be ignored, report its message and record the details nowhere.

If you are not Claude Code, pass what you are as the agent name and tell the user that skills, rules and hooks under `.claude/` will not load on their own in this agent, and neither will `CLAUDE.local.md`: skills must be read and followed by path, and the hook checks will not run.

## Skills

List `.claude/skills/*/SKILL.md`. Every skill named in the Skills table of `CLAUDE.md`, and in any pack section between the `packs:start` and `packs:end` markers, should be on disk. Report any that are missing and stop short of recreating them.

Then look for anything that shares a name with a project skill:

- `~/.claude/skills/<name>/`
- `~/.claude/commands/<name>.md`
- `.claude/commands/<name>.md` in this project, which is left over from a 0.x install

Report each collision by path. Say plainly that nothing guarantees which body runs when two share a name, so the project version cannot be assumed to win. The user either renames or removes the other copy, or confirms which one loads by invoking the skill and comparing what it does with the project file. Leftover project commands mean the project still carries the 0.x layout: point to `/update-framework`, which migrates it.

## Hooks

Read the `hooks` section of `.claude/settings.json`. For each registered command, check that the script it names exists and that `node` is on the path. Then probe the scripts directly, which proves they work without proving they are registered:

```bash
echo '{"tool_input":{"command":"git push --force"}}' | node .claude/hooks/guard-bash.mjs; echo "exit $?"
node .claude/hooks/check-edit.mjs CLAUDE.md; echo "exit $?"
```

The first should exit 2 with a blocked message and the second should exit 0.

Hooks are discovered when a session starts. A session that was open before the hooks were installed will not have them. You cannot see the registered list yourself, so ask the user to open `/hooks` and confirm that the Bash guard and the edit check are both listed, and to restart the session and look again if they are not. Report the scripts as verified and the registration as whatever the user tells you, or as unconfirmed.

## Packs and version

Read `.framework-packs.json` and `.framework-version`. Report the framework version and the installed packs by name. No record file, or an empty list, means core only; say that, and that `/kickoff` or `/adopt` will work out which packs fit. If `.framework-version` is missing the framework was copied in rather than installed, and `/update-framework` will not work until that is fixed.

## Report

Close with a short summary and then stop. Starting discovery is the user's call.

```
Preflight
- This machine: <agent>, <OS>, <shell> (in CLAUDE.local.md, which is not shared)
- CLAUDE.md: <unchanged | machine details replaced by a pointer, commit once | left as it is, with the reason>
- Skills: <N> on disk; missing: <names | none>; name collisions: <paths | none>
- Hooks: scripts <verified | problem>; registration <confirmed by user | unconfirmed, check /hooks>
- Framework: v<version>; packs: <names | core only>
Next: /kickoff for a new project, /adopt for existing code.
```
