package cli

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/tarik02-org/agx/internal/cli/ui"
	"github.com/tarik02-org/agx/internal/config"
	"github.com/tarik02-org/agx/internal/mcpinstructions"
	"github.com/tarik02-org/agx/internal/mcpskills"
	"github.com/tarik02-org/agx/internal/platform"
)

// mcpSkillServer is what explain knows of a selected server serving skills: its last fetch, as
// the daemon's cache has it, and what the explained directory does with each of its skills.
type mcpSkillServer struct {
	Server     config.ID          `json:"server"`
	Fetched    time.Time          `json:"fetched,omitzero"`
	Error      string             `json:"error,omitempty"`
	NeedsLogin bool               `json:"needs_login,omitempty"`
	Skills     []mcpskills.Choice `json:"skills"`
}

func explainMCPSkills(snapshot *config.Snapshot, cache string) []mcpSkillServer {
	store := mcpskills.NewStore(cache)
	entries := map[config.ID]mcpskills.Entry{}
	servers := []mcpSkillServer{}
	for _, r := range snapshot.Resources {
		if r.Kind != "mcp" || !snapshot.Config.MCP[r.ID].Skills {
			continue
		}
		entry, _ := store.Load(r.ID, mcpskills.Definition(snapshot, r.ID))
		entries[r.ID] = entry
		servers = append(servers, mcpSkillServer{
			Server: r.ID, Fetched: entry.Fetched, Error: entry.Error, NeedsLogin: entry.NeedsLogin,
			Skills: []mcpskills.Choice{},
		})
	}
	for _, choice := range mcpskills.Choose(snapshot, entries) {
		for i := range servers {
			if servers[i].Server == choice.Server {
				servers[i].Skills = append(servers[i].Skills, choice)
			}
		}
	}
	return servers
}

// printMCPSkills lists each skill of the selected servers serving skills with what decided it,
// under how the harness gets them.
func printMCPSkills(
	b *strings.Builder,
	out *ui.Printer,
	short pathShortener,
	snapshot *config.Snapshot,
	servers []mcpSkillServer,
) {
	if len(servers) == 0 {
		return
	}
	b.WriteString("\n" + out.Label("MCP skills") + "  ")
	switch snapshot.MCPSkillsMode {
	case "":
		b.WriteString(out.Muted("materialized for harnesses with mcp_skills: materialize; pass --harness to see one"))
	case config.MCPSkillsMaterialize:
		b.WriteString(out.Muted("materialized by agx for harness ") + out.ID(snapshot.Harness))
	case config.MCPSkillsNative:
		b.WriteString(
			out.Muted(
				"loaded by harness ",
			) + out.ID(
				snapshot.Harness,
			) + out.Muted(
				" over MCP; rules below do not apply",
			),
		)
	case config.MCPSkillsNone:
		b.WriteString(out.Muted("not given to harness ") + out.ID(snapshot.Harness))
	}
	b.WriteString("\n")
	for _, server := range servers {
		switch {
		case server.Fetched.IsZero() && server.Error == "":
			b.WriteString(out.Badge(ui.Warn, "!") + " " + out.ID(string(server.Server)) + "  " +
				out.Muted("not fetched yet; a launch selecting it fetches its skills") + "\n")
		case server.Error != "":
			b.WriteString(out.Badge(ui.Warn, "!") + " " + out.ID(string(server.Server)) + "  " + server.Error)
			if !server.Fetched.IsZero() {
				b.WriteString(out.Muted("; launches use the skills fetched " + server.Fetched.Format(time.DateTime)))
			}
			b.WriteString("\n")
		}
		for _, choice := range server.Skills {
			mark := out.Badge(ui.Error, "✗")
			if choice.Selected {
				mark = out.Badge(ui.OK, "✓")
			}
			notes := []string{}
			switch {
			case choice.Shadowed != "":
				notes = append(notes, out.Muted("shadowed by skill ")+out.ID(string(choice.Shadowed)))
			case choice.Rule == nil:
			case choice.Rule.Implicit:
				notes = append(notes, out.Muted("with MCP server ")+out.ID(string(choice.Server))+" "+
					out.Muted(explainSource(short, choice.Rule.Step.Source)))
			default:
				notes = append(notes, compactStep(out, short, snapshot.Directory, choice.Rule.Step))
			}
			b.WriteString(mark + " " + out.ID(string(choice.ID)) + "  " + strings.Join(notes, out.Muted(", ")) + "\n")
		}
	}
}

// mcpSkillChecks reports, for each server serving skills, how its skills were last fetched, as
// the daemon's cache has it; doctor does not fetch them itself.
func mcpSkillChecks(c *config.Config, cache, directory, harness string) []check {
	store := mcpskills.NewStore(cache)
	definitions := skillDefinitions(c, directory, harness)
	rows := []check{}
	for _, id := range slices.Sorted(maps.Keys(c.MCP)) {
		if !c.MCP[id].Skills {
			continue
		}
		entry, _ := store.Load(id, definitions(id))
		row := check{Group: "mcp skills", Name: string(id), Status: checkPass}
		switch {
		case entry.Error != "":
			row.Status, row.Detail = checkWarn, entry.Error
			if !entry.Fetched.IsZero() {
				row.Detail += fmt.Sprintf("; launches use the %s fetched %s",
					plural(len(entry.Skills), "skill"), entry.Fetched.Format(time.DateTime))
			}
			if entry.NeedsLogin && c.MCP[id].Auth.Secret != "" {
				row.Hint = "agx secret login " + string(c.MCP[id].Auth.Secret)
			}
		case entry.Fetched.IsZero() && harness == "" && perHarness(c.MCP[id]):
			row.Status, row.Detail = checkWarn, "skills are fetched per harness"
			row.Hint = "agx doctor --harness <name>"
		case entry.Fetched.IsZero():
			row.Status, row.Detail = checkWarn, "not fetched yet"
			row.Hint = "launch a harness that materializes MCP skills in a directory selecting " + string(id)
		default:
			row.Detail = fmt.Sprintf(
				"%s, fetched %s",
				plural(len(entry.Skills), "skill"),
				entry.Fetched.Format(time.DateTime),
			)
		}
		rows = append(rows, row)
	}
	return rows
}

// mcpInstructionsChecks reports, for each server whose instructions agx delivers, how its
// instructions were last fetched, as the daemon's cache has it; doctor does not fetch them itself.
func mcpInstructionsChecks(c *config.Config, cache, directory, harness string) []check {
	store := mcpinstructions.NewStore(cache)
	definitions := skillDefinitions(c, directory, harness)
	rows := []check{}
	for _, id := range slices.Sorted(maps.Keys(c.MCP)) {
		if !c.MCP[id].Instructions.Enabled {
			continue
		}
		entry, _ := store.Load(id, definitions(id))
		row := check{Group: "mcp instructions", Name: string(id), Status: checkPass}
		switch {
		case entry.Error != "":
			row.Status, row.Detail = checkWarn, entry.Error
			if !entry.Fetched.IsZero() {
				row.Detail += fmt.Sprintf("; launches use instructions fetched %s", entry.Fetched.Format(time.DateTime))
			}
			if entry.NeedsLogin && c.MCP[id].Auth.Secret != "" {
				row.Hint = "agx secret login " + string(c.MCP[id].Auth.Secret)
			}
		case entry.Fetched.IsZero() && harness == "" && perHarness(c.MCP[id]):
			row.Status, row.Detail = checkWarn, "instructions are fetched per harness"
			row.Hint = "agx doctor --harness <name>"
		case entry.Fetched.IsZero():
			row.Status, row.Detail = checkWarn, "not fetched yet"
			row.Hint = "launch a harness in a directory selecting " + string(id)
		case entry.Instructions == "":
			row.Detail = fmt.Sprintf("none, fetched %s", entry.Fetched.Format(time.DateTime))
		default:
			row.Detail = fmt.Sprintf(
				"%d bytes, fetched %s",
				len(entry.Instructions),
				entry.Fetched.Format(time.DateTime),
			)
		}
		rows = append(rows, row)
	}
	return rows
}

// skillDefinitions keys the cache entries of c's servers serving skills, as mcpskills.Definition
// does, for a launch of harness, empty for none, in directory: a server sending context has an
// entry per context. Directory is resolved only for servers that ask for context; one that does
// not resolve gives no tags.
func skillDefinitions(c *config.Config, directory, harness string) func(config.ID) config.MCPServer {
	var snapshot *config.Snapshot
	return func(id config.ID) config.MCPServer {
		if c.MCP[id].Context == (config.MCPContext{}) {
			return c.MCP[id]
		}
		if snapshot == nil {
			var err error
			if snapshot, err = c.Resolve(directory, harness); err != nil {
				canonical, err := platform.Canonical(directory)
				if err != nil {
					canonical = directory
				}
				snapshot = &config.Snapshot{Config: c, Directory: canonical, Harness: harness}
			}
		}
		return mcpskills.Definition(snapshot, id)
	}
}

// perHarness reports whether definition's skills are kept per harness, so that reading them
// without one finds only those of launches without a harness.
func perHarness(definition config.MCPServer) bool {
	return definition.Context.Harness && definition.Transport == "http"
}
