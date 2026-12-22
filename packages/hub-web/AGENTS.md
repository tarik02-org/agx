# agx hub web app

Conventions for `packages/hub-web`, on top of the repository's [AGENTS.md](../../AGENTS.md).

The app calls the API through `HttpApiClient` on one `ManagedRuntime` (`src/api/runtime.ts`). Components never touch the client: they read through the query options of `src/api/Api.ts` and act through the typed operations of `src/api`, one module per area (`Teams`, `Skills`, `Connections`, `Auth`, …), run with `runtime.runPromise`; a workflow of several calls is one operation there. shadcn components (Base UI) live in `src/components/ui`.

## Web conventions

- No global store: server state lives in TanStack Query (`src/api/Api.ts`), UI state in the route's search params, validated by its `validateSearch` schema. Component state is for what cannot be in a URL (a secret shown once, a pending sign-in).
- Query keys live in `Api.keys`. A mutation names what it changes in `meta: { invalidates: [...] }` (a `ConfirmDialog` in `invalidates`); the query client's mutation cache refreshes those before the mutation settles. Invalidate by hand only where order matters (leave a deleted thing's page first) or nothing is a mutation (a sign-in finished in another window).
- Dialogs are route state: a search parameter opens one (`?edit=<id>`, `?new=resource`), so it deep-links and Back closes it. Declare a page's dialog parameters as one `Schema.Struct`, spread it into the page's search schema, and open and close them with `useSearchDialogs` (`src/components/route-dialog.tsx`); render each with `RouteDialog` (or `ConfirmDialog`), which keeps its content during the close animation.
- Forms use TanStack Form through `useAppForm` and the field components of `src/components/form.tsx` (label, control, error under it, description). Validate with `formSchema(fields, rules)`, an Effect Schema used as a Standard Schema; reuse domain schemas in the rules through `Schema.is`. Put a typed server failure on its field with `showOnField`, and name the same `fields` in the mutation's `meta.error`.
- A failed load is a `LoadAlert` (with Retry) or an `ErrorAlert` (`src/components/errors.tsx`), the destructive `Alert`. A failed action is a toast: its mutation says what failed in `meta: { error: { title, fields } }` and the mutation cache shows it, one toast per action, closed when the action runs again. Red text is only for a field's own error.

## UI components

- shadcn on Base UI only (`components.json`, style `base-nova`); no native form controls: no `<select>`, `<input type="checkbox">` or `<input type="radio">`. A short fixed list is `SelectControl` / `field.SelectField`; a list worth searching (resources, people, clients, teams, credentials) is `ComboboxControl` / `field.ComboboxField` (`src/components/choice.tsx`).
- Never put a text input in a select's trigger. A searchable select shows a plain trigger button with the chosen label (`placeholder` when none); its search box (`searchPlaceholder`) is the first row of the dropdown popup.
- The same holds for every multi-value (chip) control: the box shows the chosen values as chips (each with its ×, unless locked) and an add button; the button opens a popup whose first row is the search box, listing what exists filtered by the query and, where new values are allowed, "Create <query>". No text input inside the box itself.
- Tags are edited with `field.TagsField` (`TagInput`, `src/components/tag-input.tsx`), such a chip control: existing tags come from `tagSuggestions(resources)` (`src/components/tags.tsx`); agx hub's own tags are passed as `fixed` and show locked.
- A skill is shown by name with a `$` prefix, the way it is invoked: `SkillName` / `skillLabel` for a source's skill (its own name), `ResourceName` / `resourceLabel` for a resource, which give a skill resource as `$<served name>`, what harnesses get (`src/components/skill-name.tsx`). Never write the `$` by hand.
- Text cut off at a row's edge is `TruncatedText` (`src/components/list.tsx`): one line with an ellipsis, the whole text in a tooltip when it is cut off.
- Markdown a person writes (instructions, a prompt template) is `field.MarkdownField`: the CodeMirror editor (`CodeEditor` with `prose`, loaded lazily through `src/components/lazy-code.tsx`), never a textarea. Rendered Markdown is `MarkdownView` (`src/components/skills.tsx`).
- Add a component with the shadcn CLI, never by hand: `pnpm dlx shadcn@latest add <name>…` from `packages/hub-web` (`--dry-run --diff <file>` first to replace one). Components import `cn` from the `cn` package, as the registry writes them. Review the diff and fix lint findings at their cause before using it.
- Fields: `FieldFrame` (on shadcn `Field`, `FieldLabel`, `FieldError`, `FieldDescription`) under every form field component. A slug ID is `field.SlugField`: made from the name, unique against the IDs that exist, locked until unlocked, fixed once saved.
- Dialog, page or wizard:
  - a dialog holds a short form or a confirmation: `DialogHeader`, `DialogBody` (the only part that scrolls), `DialogFooter` (`DialogCancel`, then the main action: never in the header, beside the close button); a form inside one is `<form className="contents">` so those three stay the dialog's rows;
  - a last optional step of one button (a save's message) is a `Popover` on that button, open state in the component;
  - something with several sections, tabs or a long editor (an MCP server, instructions, a prompt) is a page with its own URL;
  - creating something that needs decisions in order (adding an MCP server) is a stepped page whose step is in the URL.
- Every page has a `PageHeader` with a one-line description of what it is for, and an `EmptyState` naming the primary action.
- One person first: what someone adds is theirs and on for them (a personal resource, shared with `Me`); sharing with a team or everyone is a later, optional step on its Sharing tab. Each kind has its own entry point (Add MCP server, Import skills, Add instructions, Add a prompt); no form asks for the kind.
