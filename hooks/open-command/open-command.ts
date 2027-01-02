// Every script takes the `open_command` setting as $1 and what to open as $2,
// so the shell never parses either.
//
// The program is detached (setsid, or nohup where there is none) with its
// streams on /dev/null: run waits for the child's pipes to close, so a viewer
// holding them would block the hook until run's 30 s timeout. The script then
// watches it for 2 s, which is how one that fails is told from one that stays
// open; a failure after that goes unreported.
const OPENER_PRELUDE = `
if [ -n "$1" ]; then
  opener=$1
  command -v -- "$opener" >/dev/null || { echo "$opener: command not found" >&2; exit 127; }
else
  opener=$(command -v xdg-open || command -v open) || { echo "no xdg-open or open" >&2; exit 127; }
fi
launch() {
  if command -v setsid >/dev/null; then
    setsid -- "$opener" "$1" >/dev/null 2>&1 </dev/null &
  else
    nohup -- "$opener" "$1" >/dev/null 2>&1 </dev/null &
  fi
  pid=$!
  tries=20
  while kill -0 "$pid" 2>/dev/null; do
    [ "$tries" -gt 0 ] || return 0
    tries=$((tries - 1))
    sleep 0.1
  done
  wait "$pid" || { status=$?; echo "$opener exited with status $status" >&2; return "$status"; }
}
`

const OPEN_FILE = `${OPENER_PRELUDE}launch "$2"`

// With neither variable set the directory is in the shared /tmp, so its name
// carries the user id: one user's directory does not block another's. Anyone
// can still make that name first, to read the pictures or to plant a symlink
// that the redirect would follow. `mkdir -p` accepts either, hence the checks.
const OPEN_BYTES = `${OPENER_PRELUDE}base=\${XDG_RUNTIME_DIR:-$TMPDIR}
dir=\${base:+$base/claude-images}
dir=\${dir:-/tmp/claude-images-$(id -u)}
mkdir -p -m 700 "$dir" || exit
[ ! -L "$dir" ] && [ -O "$dir" ] || { echo "$dir is not a directory of yours" >&2; exit 1; }
chmod 700 "$dir" && base64 -d > "$dir/$2" && launch "$dir/$2"`

const argvOf = (script: string, openCommand: string, target: string) => ['sh', '-c', script, 'sh', openCommand, target]

/**
 * The argv that opens the file at `path`.
 *
 * @param openCommand the `open_command` option, one program; empty for xdg-open (or open)
 * @param path the file, which the program gets as its only argument
 * @returns what `$.process.run` takes
 */
export const openFileArgv = (openCommand: string, path: string) => argvOf(OPEN_FILE, openCommand, path)

/**
 * The argv that writes the base64 on stdin to `claude-images/fileName` and opens that.
 *
 * @param openCommand as `openFileArgv`'s
 * @param fileName a bare file name
 * @returns what `$.process.run` takes, with the base64 as its `stdin`
 */
export const openBytesArgv = (openCommand: string, fileName: string) => argvOf(OPEN_BYTES, openCommand, fileName)
