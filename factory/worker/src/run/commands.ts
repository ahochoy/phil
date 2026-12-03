// Shell commands the run agent sends to its sandbox.
//
// Two users share the container. Root is Phil: it clones, records the work, commits and pushes. `agent`
// (uid 1000) is everything untrusted: Pi, the install, the check, and whatever they start. The agent
// owns /workspace/repo (its working tree, with its own .git) and its home; it can't write /usr, /etc,
// /root, /opt/phil or Phil's git directory (/workspace/base.git, mode 700).
//
// Root never runs git on the agent's .git: it uses its own bare repo with the agent's files as the work
// tree, its own index, and no config the agent could have written. Root's execs run without a login
// shell, with a fixed PATH and git by absolute path.

/** The agent's working tree: the repo as the agent sees and edits it. */
export const REPO_DIR = "/workspace/repo";

/** A string as one single-quoted shell word. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** PATH for root's execs (no /usr/local: nothing there is needed, and npm installs there). */
export const ROOT_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const AGENT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Phil's bare repo (the clone), and the index it records the agent's work with. */
export const BASE_DIR = "/workspace/base.git";
export const BASE_INDEX = "/workspace/base.index";

/**
 * git with no global or system config, no hooks, no fsmonitor, no attributes file, no signing program
 * and no recursing into submodules: nothing the sandbox's code may have configured runs. GIT_SSL_CAINFO
 * and the like still come from the exec's env.
 *
 * A nested repository in the work tree is the exception git can't be told to ignore: to see whether it
 * changed, git runs inside it with its own config (a clean filter there runs as root). So root never
 * runs git on the agent's tree while it holds one (FIND_NESTED_GIT).
 */
export const ISOLATED_GIT =
  "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 /usr/bin/git -c core.hooksPath=/dev/null -c core.fsmonitor=false " +
  "-c commit.gpgSign=false -c core.attributesFile=/dev/null -c submodule.recurse=false";

/**
 * The first `.git` (directory, file or link) below the top of the agent's tree, or nothing. find
 * doesn't follow symlinks; run it only once the agent's processes are gone, so nothing changes under it.
 */
export const FIND_NESTED_GIT = `find ${REPO_DIR} -mindepth 2 -name .git -print -quit`;

/** Isolated git on Phil's bare repo, with the agent's files as the work tree. */
export const BASE_GIT = `GIT_DIR=${BASE_DIR} GIT_WORK_TREE=${REPO_DIR} GIT_INDEX_FILE=${BASE_INDEX} ${ISOLATED_GIT}`;

/**
 * Prefix that runs a command as `agent`: its uid, gid and groups, no way to gain privileges (setuid
 * binaries don't elevate), its own HOME and an explicit PATH.
 */
export const AS_AGENT =
  `/usr/bin/setpriv --reuid=agent --regid=agent --init-groups --no-new-privs ` +
  `/usr/bin/env HOME=/home/agent USER=agent LOGNAME=agent PATH=${AGENT_PATH}`;

/**
 * Runs a command (an install, the check) as `agent`, in a session and process group of its own, under
 * `timeout` (TERM after `seconds`, KILL 10 s later); then kills the whole group, so nothing it left
 * running in the background outlives it. (A background job of a non-interactive shell isn't a group
 * leader, so setsid doesn't fork: $! is the new group's ID.)
 */
export function inOwnGroup(command: string, seconds: number): string {
  return (
    `/usr/bin/setsid ${AS_AGENT} /usr/bin/timeout -k 10 ${seconds} /bin/bash -c ${shellQuote(command)} < /dev/null & ` +
    "pid=$!; wait $pid; code=$?; kill -KILL -- -$pid 2>/dev/null; exit $code"
  );
}

/** Kills a process group (Pi's, after its round). */
export function killGroup(pgid: number): string {
  return `kill -KILL -- -${pgid} 2>/dev/null || true`;
}

/**
 * Stops every process `agent` has before the commit and push: kills them all, again until none is
 * left (a process may fork while dying), for up to 10 tries. Zombies don't count: they run nothing,
 * and PID 1 (`sleep infinity`) never reaps them. Fails (exit 1, listing them) if any survive.
 */
export const SWEEP_COMMAND = [
  "live() { ps -u agent -o pid=,stat= | awk '$2 !~ /^Z/ {print $1}'; }",
  'for try in 1 2 3 4 5 6 7 8 9 10; do pkill -KILL -u agent; [ -z "$(live)" ] && exit 0; sleep 0.5; done',
  'echo "survivors:" $(live); exit 1',
].join("\n");
