package config

import (
	"github.com/invopop/jsonschema"

	"github.com/tarik02-org/agx/internal/sysprompt"
)

func (SystemPrompt) JSONSchemaExtend(s *jsonschema.Schema) { systemPromptSchema(s) }

// systemPromptSchema asks a patch for operations and nothing else, and other modes for text or
// a file, which a Git source holds.
func systemPromptSchema(s *jsonschema.Schema) {
	pinning(s)
	patch, _ := s.Properties.Get("patch")
	patch.MinItems = ptr(uint64(1))
	file := &jsonschema.Schema{Required: []string{"path"}}
	file.If, file.Else = requires("git"), local()
	text := forbid("patch")
	text.If, text.Then, text.Else = requires("text"), forbid(append([]string{"path"}, gitFields...)...), file
	patched := forbid(append([]string{"text", "path"}, gitFields...)...)
	patched.Required = []string{"patch"}
	s.If = when("mode", &jsonschema.Schema{Const: string(sysprompt.ModePatch)})
	s.Then, s.Else = patched, text
}

func (SystemPromptItem) JSONSchemaExtend(s *jsonschema.Schema) {
	systemPromptSchema(s)
	s.Required = []string{"id"}
	selectionEntry(
		s,
		"A system prompt edit ID, or an inline system prompt edit definition with an id.",
		&jsonschema.Schema{Ref: "#/$defs/ID"},
	)
}

// opSchema describes one patch operation, with the fields its kind takes.
func opSchema() *jsonschema.Schema {
	needle := func(description string) *jsonschema.Schema {
		return &jsonschema.Schema{Type: "string", MinLength: ptr(uint64(1)), Description: description}
	}
	operation := func(kind sysprompt.OpKind, required []string, fields map[string]*jsonschema.Schema) *jsonschema.Schema {
		properties := jsonschema.NewProperties()
		properties.Set("op", &jsonschema.Schema{Const: string(kind)})
		for _, name := range []string{"heading", "match", "with", "all", "anchor", "text"} {
			if field, ok := fields[name]; ok {
				properties.Set(name, field)
			}
		}
		return &jsonschema.Schema{
			Type:                 "object",
			Properties:           properties,
			Required:             append([]string{"op"}, required...),
			AdditionalProperties: jsonschema.FalseSchema,
		}
	}
	inserted := &jsonschema.Schema{Type: "string", Description: "Text inserted exactly, with no separator added."}
	cases := []*jsonschema.Schema{
		operation(sysprompt.OpRemoveSection, []string{"heading"}, map[string]*jsonschema.Schema{
			"heading": {
				Type:    "string",
				Pattern: `^\s*#{1,6}([ \t].*)?$`,
				Description: "A Markdown heading line, such as ## Personality: removes it through the line " +
					"before the next heading of its level or higher, outside code fences.",
			},
		}),
		operation(sysprompt.OpReplace, []string{"match"}, map[string]*jsonschema.Schema{
			"match": needle("Literal text to find."),
			"with":  {Type: "string", Description: "Its replacement; empty removes it."},
			"all":   {Type: "boolean", Description: "Replace every occurrence, not just the first."},
		}),
		operation(sysprompt.OpInsertBefore, []string{"anchor", "text"}, map[string]*jsonschema.Schema{
			"anchor": needle("Literal text to insert before, its first occurrence."),
			"text":   inserted,
		}),
		operation(sysprompt.OpInsertAfter, []string{"anchor", "text"}, map[string]*jsonschema.Schema{
			"anchor": needle("Literal text to insert after, its first occurrence."),
			"text":   inserted,
		}),
	}
	// Choosing by op reports errors more readably than oneOf.
	choose := cases[len(cases)-1]
	for i := len(cases) - 2; i >= 0; i-- {
		kind, _ := cases[i].Properties.Get("op")
		choose = &jsonschema.Schema{If: when("op", kind), Then: cases[i], Else: choose}
	}
	choose.Description = "A literal patch operation: remove_section, replace, insert_before or insert_after."
	return choose
}
