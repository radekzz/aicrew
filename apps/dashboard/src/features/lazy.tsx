import { lazy, Suspense, type ComponentProps } from "react";
import { Skeleton } from "@/components/ui/misc";

const WorkflowGraphImpl = lazy(() => import("./graph/WorkflowGraph"));
const LogTerminalImpl = lazy(() => import("./logs/LogTerminal"));
const MarkdownImpl = lazy(() => import("./markdown/Markdown"));

export function WorkflowGraph(p: ComponentProps<typeof WorkflowGraphImpl>) {
  return (
    <Suspense fallback={<Skeleton className="h-full min-h-60 w-full" />}>
      <WorkflowGraphImpl {...p} />
    </Suspense>
  );
}

export function LogTerminal(p: ComponentProps<typeof LogTerminalImpl>) {
  return (
    <Suspense fallback={<Skeleton className="h-full w-full" />}>
      <LogTerminalImpl {...p} />
    </Suspense>
  );
}

export function Markdown(p: ComponentProps<typeof MarkdownImpl>) {
  return (
    <Suspense fallback={<div className="space-y-2"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-4" /><Skeleton className="h-4 w-5/6" /></div>}>
      <MarkdownImpl {...p} />
    </Suspense>
  );
}
