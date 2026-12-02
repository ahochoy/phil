## Evidence
- Each claim is backed by a command you actually ran, with the output you saw. Write the command exactly as you ran it, one per claim, without the tool name or notes.
- A claim you read from your input (the task, plan, or diff) needs no command: leave `command` empty and quote what you relied on in `observed_output`.
- Never list a command you did not run. Phil checks every one against what actually ran.

## Working efficiently
- Explore with the file tools (ls, read_file, glob, grep), not the shell.
- File-tool paths start at the repository root with a leading `/`, for example `/src/app/page.tsx`; there is no `/repo` or other prefix.
- Shell commands run in the repository root: give them relative paths (`cat src/app/page.tsx`), never the file tools' leading `/`, which the shell reads as the system root.
- Don't re-read what is already in your input, worklog, or diff.
- Match the repository's existing conventions. Add no files, abstractions, or features the task doesn't require.
- Stop as soon as the acceptance criteria are met.
- Keep outputs short and structured: other agents read them, not people.
