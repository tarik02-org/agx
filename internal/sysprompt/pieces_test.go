package sysprompt

import (
	"slices"
	"testing"
)

func TestApplyPieces(t *testing.T) {
	edits := []Edit{
		{ID: "a", Target: TargetHost, Mode: ModeAppend, Text: "Appended."},
		{ID: "p", Target: TargetHost, Mode: ModePatch, Order: 1, Patch: []Op{
			{Op: OpReplace, Match: "x", With: "y", All: true},
			{Op: OpReplace, Match: "only-second", With: "z"},
			{Op: OpReplace, Match: "nowhere", With: "w"},
		}},
	}
	got, misses := ApplyPieces([]string{"x one", "x two only-second"}, 0, For(edits, TargetHost))
	if !slices.Equal(got, []string{"y one\n\nAppended.", "y two z"}) {
		t.Fatalf("pieces %q", got)
	}
	if len(misses) != 1 || misses[0].Op != 2 {
		t.Fatalf("an operation misses only when no piece matches: %+v", misses)
	}

	got, _ = ApplyPieces([]string{"x"}, -1, edits[:1])
	if !slices.Equal(got, []string{"x"}) {
		t.Fatalf("without a primary piece, appends change nothing: %q", got)
	}

	skip := Edit{ID: "s", Target: TargetHost, Mode: ModePatch, OnMiss: OnMissSkip, Patch: []Op{
		{Op: OpReplace, Match: "x", With: "y"},
		{Op: OpReplace, Match: "nowhere", With: "w"},
	}}
	got, misses = ApplyPieces([]string{"x", "x"}, 0, []Edit{skip})
	if !slices.Equal(got, []string{"x", "x"}) || len(misses) != 1 || !misses[0].Skipped {
		t.Fatalf("a skipped edit changes no piece: %q, %+v", got, misses)
	}
}
