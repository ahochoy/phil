// Shell commands the run agent sends to its sandbox. Everything the coding agent or the repo's own code
// can touch (its processes, the repo's .git/config and hooks, the global git config) is untrusted, so
// the commands that commit and push the reviewed work guard against it.

/** A string as one single-quoted shell word. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * git with no global or system config, no hooks, no fsmonitor and no signing program: nothing the
 * sandbox's code may have configured runs. GIT_SSL_CAINFO and the like still come from the exec's env.
 */
export const ISOLATED_GIT =
  "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgSign=false";

/**
 * Runs a command (an install, the check) in a session and process group of its own and waits for it;
 * then kills the whole group, so nothing it left running in the background outlives it.
 * (A background job of a non-interactive shell isn't a group leader, so setsid doesn't fork: $! is the
 * new group's ID.)
 */
export function inOwnGroup(command: string): string {
  return `setsid bash -lc ${shellQuote(command)} < /dev/null & pid=$!; wait $pid; code=$?; kill -KILL -- -$pid 2>/dev/null; exit $code`;
}

/** Kills a process group (Pi's, after its round). */
export function killGroup(pgid: number): string {
  return `kill -KILL -- -${pgid} 2>/dev/null || true`;
}

/**
 * Stops every process left in the container before the commit and push, and fails (exit 1, listing
 * them) if any survive three passes. Kept:
 *   - PID 1 (the image's `sleep infinity`);
 *   - this shell and its ancestors (the exec that runs it, whatever spawned that);
 *   - the subshell doing the listing ($BASHPID);
 *   - processes whose executable is /usr/local/bin/sandbox-shim (the Sandbox SDK's file server);
 *   - zombies, which can't be killed and run nothing (PID 1 never reaps them).
 * Everything else (Pi's leftovers, servers a check started, anything that daemonized) is killed.
 */
export const SWEEP_COMMAND = [
  'keep=" 1 $$ "; p=$$',
  "while :; do p=$(awk '/^PPid:/{print $2}' /proc/$p/status 2>/dev/null); case \"$p\" in ''|0|1) break;; esac; keep=\"$keep$p \"; done",
  "others() {",
  "  for d in /proc/[0-9]*; do",
  '    pid=${d#/proc/}',
  '    case "$keep $BASHPID " in *" $pid "*) continue;; esac',
  '    [ "$(readlink "$d/exe" 2>/dev/null)" = /usr/local/bin/sandbox-shim ] && continue',
  "    st=$(awk '/^State:/{print $2}' \"$d/status\" 2>/dev/null)",
  "    case \"$st\" in ''|Z|X) continue;; esac",
  '    echo "$pid"',
  "  done",
  "}",
  'for pass in 1 2 3; do for pid in $(others); do kill -KILL "$pid" 2>/dev/null; done; done',
  'left=$(others); [ -z "$left" ] || { echo "survivors:" $left; exit 1; }',
].join("\n");
