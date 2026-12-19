package sysprompt

import (
	"encoding/json"
	"errors"
	"os"
	"testing"
)

// The cases packages/system-prompt passes too, so agx and agx hub patch alike.
type shared struct {
	Name   string `json:"name"`
	Target Target `json:"target"`
	Text   string `json:"text"`
	Edits  []Edit `json:"edits"`
	Result string `json:"result"`
	Misses []Miss `json:"misses"`
}

func TestSharedCases(t *testing.T) {
	b, err := os.ReadFile("../../packages/system-prompt/test/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []shared
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			target := c.Target
			if target == "" {
				target = TargetBase
			}
			got, misses := Apply(c.Text, For(c.Edits, target))
			if got != c.Result {
				t.Fatalf("result:\n%q\nwant:\n%q", got, c.Result)
			}
			if len(misses) != len(c.Misses) {
				t.Fatalf("misses %+v, want %+v", misses, c.Misses)
			}
			for i, m := range misses {
				w := c.Misses[i]
				if m.Edit != w.Edit || m.Op != w.Op || m.Skipped != w.Skipped {
					t.Fatalf("miss %d: %+v, want %+v", i, m, w)
				}
			}
		})
	}
}

func TestPlanBase(t *testing.T) {
	noDefault := func() (string, error) { return "", ErrNoDefault }
	def := func() (string, error) { return "# Default\nBe helpful.\n\n# Personality\nWarm.\n", nil }

	t.Run("appends only use the native append without reading the default", func(t *testing.T) {
		p, err := PlanBase([]Edit{
			{ID: "a", Target: TargetBase, Mode: ModeAppend, Text: "One."},
			{ID: "b", Target: TargetBase, Mode: ModeAppend, Text: "Two."},
			{ID: "h", Target: TargetHost, Mode: ModeReplace, Text: "Host."},
		}, noDefault)
		if err != nil || p.Replaced || p.Append != "One.\n\nTwo." {
			t.Fatalf("plan %+v, %v", p, err)
		}
	})

	t.Run("a replace needs no default", func(t *testing.T) {
		p, err := PlanBase([]Edit{
			{ID: "a", Target: TargetBase, Mode: ModePatch, Patch: []Op{{Op: OpReplace, Match: "x", With: "y"}}},
			{ID: "b", Target: TargetBase, Mode: ModeReplace, Text: "Mine.", Order: 1},
			{ID: "c", Target: TargetBase, Mode: ModeAppend, Text: "Kept.", Order: 2},
		}, noDefault)
		if err != nil || !p.Replaced || p.Replace != "Mine.\n\nKept." || len(p.Misses) != 0 {
			t.Fatalf("plan %+v, %v", p, err)
		}
	})

	t.Run("a patch applies to the default", func(t *testing.T) {
		p, err := PlanBase([]Edit{
			{
				ID:     "p",
				Target: TargetBase,
				Mode:   ModePatch,
				Patch:  []Op{{Op: OpRemoveSection, Heading: "# Personality"}},
			},
			{ID: "q", Target: TargetBase, Mode: ModePrepend, Text: "First.", Order: 1},
		}, def)
		if err != nil || !p.Replaced || p.Replace != "First.\n\n# Default\nBe helpful.\n\n" {
			t.Fatalf("plan %q, %v", p.Replace, err)
		}
	})

	t.Run("without the default only the appends remain", func(t *testing.T) {
		p, err := PlanBase([]Edit{
			{ID: "p", Target: TargetBase, Mode: ModePrepend, Text: "First."},
			{ID: "a", Target: TargetBase, Mode: ModeAppend, Text: "Last."},
		}, noDefault)
		if !errors.Is(err, ErrNoDefault) || p.Replaced || p.Append != "Last." {
			t.Fatalf("plan %+v, %v", p, err)
		}
	})
}

func TestOpValidate(t *testing.T) {
	for _, o := range []Op{
		{Op: OpRemoveSection, Heading: "Personality"},
		{Op: OpRemoveSection, Heading: "#Personality"},
		{Op: OpReplace},
		{Op: OpInsertAfter},
		{Op: "rewrite"},
	} {
		if o.Validate() == nil {
			t.Errorf("%+v validated", o)
		}
	}
	if err := (Op{Op: OpRemoveSection, Heading: "## Personality"}).Validate(); err != nil {
		t.Error(err)
	}
}
