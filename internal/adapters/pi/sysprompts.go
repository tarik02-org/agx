package pi

import (
	"encoding/json"
	"fmt"
	"slices"

	"github.com/tarik02-org/agx/internal/adapters"
	"github.com/tarik02-org/agx/internal/sysprompt"
)

// prependExtension puts text before the prompt Pi builds for each run.
const prependExtension = `export default function (pi) {
  const prefix = %s;
  pi.on('before_agent_start', (event) => ({ systemPrompt: prefix + '\n\n' + event.systemPrompt }));
}
`

// systemPrompts delivers the launch's base edits: appends with another --append-system-prompt,
// a replacement with --system-prompt, and prepends through an extension. agx cannot read Pi's
// default prompt, so patches do not apply.
func systemPrompts(l adapters.Launch) ([]string, error) {
	base := sysprompt.For(l.SystemPrompts, sysprompt.TargetBase)
	if len(base) == 0 {
		return nil, nil
	}
	if adapters.HasFlag(l.Target.Arguments, "--system-prompt") {
		l.Warn("the launch sets Pi's system prompt itself; base system prompt edits do not apply")
		return nil, nil
	}
	kept := slices.DeleteFunc(slices.Clone(base), func(e sysprompt.Edit) bool {
		if e.Mode == sysprompt.ModePatch {
			l.Warn(
				fmt.Sprintf(
					"system prompt %s patches Pi's base prompt, which agx cannot read; it does not apply",
					e.ID,
				),
			)
			return true
		}
		return false
	})
	args := []string{}
	if replace := lastReplace(kept); replace >= 0 {
		text, _ := sysprompt.Apply("", kept[replace:])
		path, err := l.WriteLaunchFile("system-prompt.md", text)
		if err != nil {
			return nil, err
		}
		return append(args, "--system-prompt", path), nil
	}
	var appends, prepends []sysprompt.Edit
	for _, e := range kept {
		if e.Mode == sysprompt.ModePrepend {
			prepends = append(prepends, e)
		} else {
			appends = append(appends, e)
		}
	}
	if len(appends) > 0 {
		text, _ := sysprompt.Apply("", appends)
		path, err := l.WriteLaunchFile("append-system-prompt.md", text)
		if err != nil {
			return nil, err
		}
		args = append(args, "--append-system-prompt", path)
	}
	if len(prepends) > 0 {
		text, _ := sysprompt.Apply("", prepends)
		encoded, err := json.Marshal(text)
		if err != nil {
			return nil, err
		}
		path, err := l.WriteLaunchFile("system-prompt-extension.mjs", fmt.Sprintf(prependExtension, encoded))
		if err != nil {
			return nil, err
		}
		args = append(args, "--extension", path)
	}
	return args, nil
}

// lastReplace is the index of the last replacing edit, -1 without one.
func lastReplace(edits []sysprompt.Edit) int {
	for i := len(edits) - 1; i >= 0; i-- {
		if edits[i].Mode == sysprompt.ModeReplace {
			return i
		}
	}
	return -1
}
