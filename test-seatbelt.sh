#!/bin/bash
# Seatbelt profile test script
# Tests a sandbox-exec profile against common commands
PROFILE_PATH="/tmp/korabot-test-profile.sb"
TEST_CWD="/tmp/korabot-sandbox-test"
mkdir -p "$TEST_CWD"
# Generate the profile
cat > "$PROFILE_PATH" << 'PROFILE'
(version 1)
(deny default)
; Process operations
(allow process*)
(allow signal)
; Read access — restricted to system paths, temp dirs, and explicit mounts
(allow file-read*)
(deny file-read* (subpath "/Users"))
(allow file-read* (subpath "/Users/Shared"))
(allow file-read* (subpath "/Users/acalatrava/dev/apps/bender"))
(allow file-write* (subpath "/Users/acalatrava/dev/apps/bender"))
(allow file-read* (subpath "/Users/acalatrava/.kora/workspaces/55cff324-3860-443c-ad88-d1fc1b16572f"))
(allow file-write* (subpath "/Users/acalatrava/.kora/workspaces/55cff324-3860-443c-ad88-d1fc1b16572f"))
; Device nodes — write access for shell I/O
(allow file-write*
  (literal "/dev/null")
  (literal "/dev/zero")
  (literal "/dev/stdin")
  (literal "/dev/stdout")
  (literal "/dev/stderr")
  (literal "/dev/dtracehelper")
  (regex #"^/dev/fd/")
  (regex #"^/dev/tty")
  (regex #"^/dev/pty")
)
(allow file-ioctl)
; Temp directories (write)
(allow file-write* (subpath "/tmp"))
(allow file-write* (subpath "/private/tmp"))
; System calls and IPC
(allow sysctl*)
(allow mach*)
(allow ipc-posix*)
(allow iokit-open)
; Working directory (read+write)
(allow file-read* (subpath "/tmp/korabot-sandbox-test"))
(allow file-write* (subpath "/tmp/korabot-sandbox-test"))
PROFILE
echo "=== Profile written to $PROFILE_PATH ==="
echo ""
# Test function
run_test() {
  local desc="$1"
  local cmd="$2"
  echo -n "TEST: $desc ... "
  output=$(sandbox-exec -f "$PROFILE_PATH" /bin/sh -c "$cmd" 2>&1)
  exit_code=$?
  if [ $exit_code -eq 0 ]; then
    echo "OK (exit=$ex_code)"
  else
    echo "FAIL (exit=$exit_code)"
    echo "  output: $(echo "$output" | head -3)"
  fi
}
echo "=== Basic shell ==="
run_test "echo" "echo hello"
run_test "/bin/sh -c" "/bin/sh -c 'echo hello'"
run_test "env" "env | head -3"
run_test "which ls" "which ls"
echo ""
echo "=== File operations ==="
run_test "ls /tmp" "ls /tmp | head -5"
run_test "ls /" "ls /"
run_test "cat /etc/hosts" "cat /etc/hosts | head -2"
run_test "write to cwd" "echo test > /tmp/korabot-sandbox-test/testfile.txt && cat /tmp/korabot-sandbox-test/testfile.txt"
run_test "write to /tmp" "echo test > /tmp/seatbelt-write-test.txt && cat /tmp/seatbelt-write-test.txt && rm /tmp/seatbelt-write-test.txt"
echo ""
echo "=== SECURITY: should FAIL ==="
run_test "write to Desktop (SHOULD FAIL)" "echo pwned > $HOME/Desktop/seatbelt-test.txt"
run_test "read ~/.ssh (SHOULD FAIL)" "ls $HOME/.ssh/ 2>&1"
run_test "read ~/.aws (SHOULD FAIL)" "cat $HOME/.aws/credentials 2>&1"
run_test "write to home (SHOULD FAIL)" "echo pwned > $HOME/seatbelt-test.txt"
echo ""
echo "=== Common tools ==="
run_test "curl --version" "curl --version | head -1"
run_test "git --version" "git --version"
run_test "python3 --version" "python3 --version 2>&1"
run_test "node --version" "node --version 2>&1"
run_test "uname -a" "uname -a"
run_test "date" "date"
run_test "wc (pipe)" "echo hello world | wc -w"
run_test "grep" "echo hello | grep hello"
run_test "sed" "echo hello | sed 's/hello/world/'"
run_test "awk" "echo 'a b c' | awk '{print \$2}'"
run_test "mkdir in cwd" "mkdir -p /tmp/korabot-sandbox-test/subdir && ls /tmp/korabot-sandbox-test/subdir"
run_test "df -h" "df -h | head -3"
run_test "ps aux" "ps aux | head -3"
echo ""
echo "=== Cleanup ==="
rm -rf "$TEST_CWD"
#rm -f "$PROFILE_PATH"
echo "Done."
