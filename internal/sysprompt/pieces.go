package sysprompt

// ApplyPieces applies host edits to the pieces of text one request carries, such as an Agent SDK
// application's append and system prompt. Append, prepend and replace change only the piece at
// primary (none when primary is out of range); a patch applies to every piece, and an operation
// misses only when it changes no piece. An edit with on_miss skip and a miss changes no piece.
func ApplyPieces(pieces []string, primary int, edits []Edit) ([]string, []Miss) {
	out := append([]string(nil), pieces...)
	misses := []Miss{}
	hasPrimary := primary >= 0 && primary < len(out)
	for _, e := range edits {
		switch e.Mode {
		case ModeAppend, ModePrepend, ModeReplace:
			if hasPrimary {
				out[primary], _ = Apply(out[primary], []Edit{e})
			}
		case ModePatch:
			patched := append([]string(nil), out...)
			missed := []Miss{}
			for i, o := range e.Patch {
				found := false
				for j := range patched {
					if next, ok := apply(patched[j], o); ok {
						patched[j], found = next, true
					}
				}
				if !found {
					missed = append(missed, Miss{Edit: e.ID, Op: i, Skipped: e.OnMiss == OnMissSkip, Reason: reason(o)})
				}
			}
			misses = append(misses, missed...)
			if e.OnMiss == OnMissSkip && len(missed) > 0 {
				continue
			}
			out = patched
		}
	}
	return out, misses
}
