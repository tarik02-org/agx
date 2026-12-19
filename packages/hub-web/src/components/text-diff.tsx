/** The unified diff of two texts through `@pierre/diffs`, such as a default system prompt and the prompt edited. */
import { MultiFileDiff } from "@pierre/diffs/react";
import { useTheme } from "next-themes";

export function TextDiff({
  name,
  before,
  after,
  empty = "No change.",
}: {
  /** The file name the diff is shown under; its extension picks the highlighting. */
  readonly name: string;
  readonly before: string;
  readonly after: string;
  /** What shows when the two are the same. */
  readonly empty?: string;
}) {
  const { resolvedTheme } = useTheme();
  if (before === after) {
    return <p className="p-6 text-center text-sm text-muted-foreground">{empty}</p>;
  }
  return (
    <MultiFileDiff
      oldFile={{ name, contents: before }}
      newFile={{ name, contents: after }}
      options={{
        diffStyle: "unified",
        overflow: "wrap",
        themeType: resolvedTheme === "dark" ? "dark" : "light",
        disableFileHeader: true,
        lineDiffType: "word",
      }}
    />
  );
}
