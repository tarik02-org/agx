//go:build !windows

package wrapper

import (
	"os/exec"
	"syscall"
)

// passthrough replaces agx with a native command it does not manage, which then owns the
// terminal, its signals, and the exit status.
func passthrough(cmd *exec.Cmd) error {
	if cmd.Err != nil {
		return cmd.Err
	}
	return ReplaceProcess(cmd.Path, cmd.Args, cmd.Env)
}

// ReplaceProcess is a variable for tests, including those of packages that launch harnesses
// through this one, whose process must go on to report their results.
var ReplaceProcess = syscall.Exec
