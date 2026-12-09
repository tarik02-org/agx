/**
 * Skill files as the viewer, the editor and the diffs see them: a version's files by path, what changed between two
 * sets of them (a version and the one before, a fork and its upstream, a draft and what it was opened from), and the
 * files a save sends.
 */
import * as Skill from "@agx-hub/domain/Skill";
import type { DiffFileInput } from "@pierre/diffs";
import * as Option from "effect/Option";

/** One file: its text, or for a binary file the stored blob (`hash`) or the bytes of an upload (`upload`, base64). */
export interface FileState {
  readonly path: string;
  readonly executable: boolean;
  /** `null` for a binary file. */
  readonly text: string | null;
  /** The blob a stored file is, when it was not changed since it was read. */
  readonly hash: string | null;
  /** The base64 bytes of a binary file uploaded in the editor. */
  readonly upload: string | null;
  readonly size: number;
}

/** A skill's files by path. */
export type Files = ReadonlyMap<string, FileState>;

export const emptyFiles: Files = new Map();

/** The files of a version as read from the API. */
export const filesOf = (contents: Skill.SkillContents): Files =>
  new Map(
    contents.files.map((file) => [
      file.path,
      { path: file.path, executable: file.executable, text: file.text, hash: file.hash, upload: null, size: file.size },
    ]),
  );

/** Whether two files hold the same: equal text, or the same blob or upload, and the same executable flag. */
const sameFile = (a: FileState, b: FileState): boolean =>
  a.executable === b.executable &&
  (a.text !== null || b.text !== null
    ? a.text === b.text
    : (a.hash !== null && a.hash === b.hash) || (a.upload !== null && a.upload === b.upload));

type ChangeKind = "added" | "modified" | "deleted";

export interface FileChange {
  readonly path: string;
  readonly kind: ChangeKind;
  readonly before: FileState | null;
  readonly after: FileState | null;
}

/** Every file that differs from `before` to `after`, by path. */
export const changesBetween = (before: Files, after: Files): ReadonlyArray<FileChange> =>
  [...new Set([...before.keys(), ...after.keys()])]
    .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap((path): Array<FileChange> => {
      const old = before.get(path);
      const next = after.get(path);
      if (old === undefined) {
        return next === undefined ? [] : [{ path, kind: "added", before: null, after: next }];
      }
      if (next === undefined) {
        return [{ path, kind: "deleted", before: old, after: null }];
      }
      return sameFile(old, next) ? [] : [{ path, kind: "modified", before: old, after: next }];
    });

/** What a diff shows for a file: its text, or a line saying it is binary. */
const diffTextOf = (file: FileState): string =>
  file.text ?? `(binary file, ${file.size} bytes${file.executable ? ", executable" : ""})\n`;

/**
 * The two sides of a change as `@pierre/diffs` takes them, `null` for a change with neither. No `cacheKey`: a draft's
 * text has no hash, and a key that does not cover the whole text shows a stale render.
 */
export const diffInputOf = (change: FileChange): DiffFileInput | null => {
  const side = (file: FileState) => ({ name: change.path, contents: diffTextOf(file) });
  const { before, after } = change;
  if (before === null) {
    return after === null ? null : { oldFile: null, newFile: side(after) };
  }
  return { oldFile: side(before), newFile: after === null ? null : side(after) };
};

/** The files a save sends: text as text, an upload as its bytes, an unchanged binary file by its blob. */
export const draftFilesOf = (files: Files): ReadonlyArray<Skill.DraftFile> =>
  [...files.values()].map((file) => ({
    path: file.path,
    executable: file.executable,
    content:
      file.text !== null
        ? Skill.FileContent.cases.Text.make({ text: file.text })
        : file.upload !== null
          ? Skill.FileContent.cases.Upload.make({ base64: file.upload })
          : Skill.FileContent.cases.Stored.make({ hash: file.hash ?? "" }),
  }));

/** `files` with `path` set to `file` (or removed, for `null`). */
export const withFile = (files: Files, path: string, file: FileState | null): Files => {
  const next = new Map(files);
  if (file === null) {
    next.delete(path);
  } else {
    next.set(path, file);
  }
  return next;
};

/** `files` with one file's text changed. */
export const withText = (files: Files, path: string, text: string): Files => {
  const file = files.get(path);
  return file === undefined
    ? files
    : withFile(files, path, { ...file, text, hash: null, size: new TextEncoder().encode(text).byteLength });
};

/** `files` with a file moved; its content stays. */
export const renamed = (files: Files, from: string, to: string): Files => {
  const file = files.get(from);
  return file === undefined || from === to ? files : withFile(withFile(files, from, null), to, { ...file, path: to });
};

/**
 * A file taken from upstream into a fork: as upstream has it, except that `SKILL.md` keeps the fork's own name (a
 * skill's name is its directory's).
 */
const takenFile = (file: FileState, forkName: string, upstreamName: string): FileState => {
  if (file.path !== "SKILL.md" || file.text === null || forkName === upstreamName) {
    return file;
  }
  return Option.match(Skill.renameSkillMd(file.text, forkName), {
    onNone: () => file,
    onSome: (text) => ({ ...file, text, hash: null }),
  });
};

/** The draft with every file of `upstream` taken: upstream's files, under the fork's name. */
export const takeAll = (upstream: Files, forkName: string, upstreamName: string): Files =>
  new Map([...upstream].map(([path, file]) => [path, takenFile(file, forkName, upstreamName)]));

/** The draft with one path as upstream has it: taken, or removed when upstream has no such file. */
export const takeOne = (draft: Files, upstream: Files, path: string, forkName: string, upstreamName: string): Files => {
  const file = upstream.get(path);
  return withFile(draft, path, file === undefined ? null : takenFile(file, forkName, upstreamName));
};

/**
 * A draft started on `base`, moved onto `head` (the skill was saved again meanwhile): `head`'s files with the draft's
 * own changes on top. `conflicts` are the paths both changed, differently; the draft's side wins there.
 */
export const rebased = (
  base: Files,
  draft: Files,
  head: Files,
): { readonly files: Files; readonly conflicts: ReadonlyArray<string> } => {
  const theirs = new Map(changesBetween(base, head).map((change) => [change.path, change]));
  return changesBetween(base, draft).reduce<{ files: Files; conflicts: Array<string> }>(
    (result, change) => {
      const other = theirs.get(change.path);
      const same =
        other === undefined ||
        (change.after === null ? other.after === null : other.after !== null && sameFile(change.after, other.after));
      return {
        files: withFile(result.files, change.path, change.after),
        conflicts: same ? result.conflicts : [...result.conflicts, change.path],
      };
    },
    { files: head, conflicts: [] },
  );
};
