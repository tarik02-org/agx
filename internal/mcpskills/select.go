package mcpskills

import (
	"maps"
	"slices"

	"github.com/tarik02-org/agx/internal/config"
)

// Choice is what a launch does with one skill a server serves.
type Choice struct {
	Server config.ID `json:"server"`
	// ID is the skill's ID in the launch's configuration, <server>/<name>.
	ID    config.ID   `json:"id"`
	Skill CachedSkill `json:"skill"`
	// Selected is set when the launch gets the skill; Rule is the rule that decided, nil when no
	// rule names it.
	Selected bool                 `json:"selected"`
	Rule     *config.MCPSkillRule `json:"rule,omitempty"`
	// Shadowed names the configured skill of the same native name the launch gets instead.
	Shadowed config.ID `json:"shadowed,omitempty"`
}

// Choose decides, for each skill in entries of the snapshot's servers serving skills, whether the
// launch gets it. A configured skill wins over a served one with the same native name, and of
// servers serving the same name, the first by ID wins, so no harness shows a name twice.
func Choose(snapshot *config.Snapshot, entries map[config.ID]Entry) []Choice {
	names := map[string]config.ID{}
	for _, r := range snapshot.Resources {
		if r.Kind == "skill" {
			names[snapshot.Config.Skills[r.ID].NativeName()] = r.ID
		}
	}
	choices := []Choice{}
	for _, server := range slices.Sorted(maps.Keys(entries)) {
		for _, skill := range entries[server].Skills {
			c := Choice{Server: server, ID: config.ID(string(server) + "/" + skill.Name), Skill: skill}
			c.Selected, c.Rule = snapshot.MCPSkillSelected(server, skill.Name)
			if _, configured := snapshot.Config.Skills[c.ID]; configured {
				c.Shadowed = c.ID
			} else if other, taken := names[skill.Name]; taken {
				c.Shadowed = other
			}
			if c.Shadowed != "" {
				c.Selected = false
			}
			if c.Selected {
				names[skill.Name] = c.ID
			}
			choices = append(choices, c)
		}
	}
	return choices
}

// With returns snapshot with the chosen skills added as skill directories from the store, each
// named <server>/<name> and marked with its server. The snapshot keeps its ID: it identifies the
// configuration resolved, and the skills' content travels in their hashes.
func With(snapshot *config.Snapshot, store Store, choices []Choice) *config.Snapshot {
	out := *snapshot
	c := *snapshot.Config
	c.Skills = maps.Clone(c.Skills)
	out.Config = &c
	out.Resources = slices.Clone(snapshot.Resources)
	out.SkillHashes = maps.Clone(snapshot.SkillHashes)
	if out.SkillHashes == nil {
		out.SkillHashes = map[config.ID]string{}
	}
	for _, choice := range choices {
		if !choice.Selected {
			continue
		}
		skill := config.Skill{
			Path:   store.Tree(choice.Skill),
			MCP:    choice.Server,
			Source: config.Source{Path: choice.Skill.URI},
		}
		hash, err := skill.ContentHash()
		if err != nil {
			// A directory removed under the cache; the next fetch writes it again.
			continue
		}
		c.Skills[choice.ID] = skill
		out.Resources = append(out.Resources, config.Resource{Kind: "skill", ID: choice.ID})
		out.SkillHashes[choice.ID] = hash
	}
	return &out
}
