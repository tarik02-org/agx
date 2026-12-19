package sysprompt

import v1 "github.com/tarik02-org/agx/gen/agx/v1"

// ToProto describes edits for the management API.
func ToProto(edits []Edit) []*v1.SystemPromptEdit {
	out := make([]*v1.SystemPromptEdit, 0, len(edits))
	for _, e := range edits {
		m := &v1.SystemPromptEdit{
			Id:     e.ID,
			Target: string(e.Target),
			Mode:   string(e.Mode),
			Text:   e.Text,
			Order:  int32(e.Order), //nolint:gosec // orders are small
			OnMiss: string(e.OnMiss),
		}
		for _, o := range e.Patch {
			m.Patch = append(m.Patch, &v1.SystemPromptOp{
				Op:      string(o.Op),
				Heading: o.Heading,
				Match:   o.Match,
				With:    o.With,
				All:     o.All,
				Anchor:  o.Anchor,
				Text:    o.Text,
			})
		}
		out = append(out, m)
	}
	return out
}

// FromProto reads edits the management API describes.
func FromProto(edits []*v1.SystemPromptEdit) []Edit {
	out := make([]Edit, 0, len(edits))
	for _, m := range edits {
		e := Edit{
			ID:     m.GetId(),
			Target: Target(m.GetTarget()),
			Mode:   Mode(m.GetMode()),
			Text:   m.GetText(),
			Order:  int(m.GetOrder()),
			OnMiss: OnMiss(m.GetOnMiss()),
		}
		for _, o := range m.GetPatch() {
			e.Patch = append(e.Patch, Op{
				Op:      OpKind(o.GetOp()),
				Heading: o.GetHeading(),
				Match:   o.GetMatch(),
				With:    o.GetWith(),
				All:     o.GetAll(),
				Anchor:  o.GetAnchor(),
				Text:    o.GetText(),
			})
		}
		out = append(out, e)
	}
	return out
}
