/**
 * The code editor and the diff view, loaded on first render: CodeMirror's languages and the diff renderer would
 * otherwise put over a megabyte into every skill page's chunk, though most visits only read a file.
 */
import { lazy, Suspense } from "react";
import type { ComponentProps } from "react";
import { Skeleton } from "#/components/ui/skeleton.tsx";

const LoadedCodeEditor = lazy(() =>
  import("#/components/code-editor.tsx").then((module) => ({ default: module.CodeEditor })),
);
const LoadedSkillDiff = lazy(() =>
  import("#/components/skill-diff.tsx").then((module) => ({ default: module.SkillDiff })),
);
const LoadedInstructionDiff = lazy(() =>
  import("#/components/instruction-diff.tsx").then((module) => ({ default: module.InstructionDiff })),
);

export function CodeEditor(props: ComponentProps<typeof LoadedCodeEditor>) {
  return (
    <Suspense fallback={<Skeleton className="h-96 w-full" />}>
      <LoadedCodeEditor {...props} />
    </Suspense>
  );
}

export function SkillDiff(props: ComponentProps<typeof LoadedSkillDiff>) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <LoadedSkillDiff {...props} />
    </Suspense>
  );
}

export function InstructionDiff(props: ComponentProps<typeof LoadedInstructionDiff>) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <LoadedInstructionDiff {...props} />
    </Suspense>
  );
}

const LoadedTextDiff = lazy(() =>
  import("#/components/text-diff.tsx").then((module) => ({ default: module.TextDiff })),
);

export function TextDiff(props: ComponentProps<typeof LoadedTextDiff>) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <LoadedTextDiff {...props} />
    </Suspense>
  );
}
