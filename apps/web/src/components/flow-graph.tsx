import '@xyflow/react/dist/style.css';
import {
  Background,
  BaseEdge,
  type Connection,
  Controls,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getBezierPath,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from '@xyflow/react';
import { Plus, UserCheck, X } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import type { RunStepStatus } from '@pm/shared';
import { StatusBadge } from '@/components/status-badge';
import { layout, NODE_HEIGHT, NODE_WIDTH } from '@/lib/flow';
import { useTheme } from '@/lib/theme';
import { cn, coarsePointer } from '@/lib/utils';

export type FlowNodeInfo = {
  key: string;
  name: string;
  dependsOn: string[];
  /** Step number as the agent sees it ("Step 2 of 5"). */
  number: number;
  requireHuman?: boolean;
  /** Run mode: the status of the step in the run. */
  status?: RunStepStatus;
};

type Callbacks = {
  onAddBelow?: (key: string) => void;
  onAddBeside?: (key: string, side: 'left' | 'right') => void;
  onConnect?: (source: string, target: string) => void;
  onDisconnect?: (source: string, target: string) => void;
};

type Props = Callbacks & {
  steps: FlowNodeInfo[];
  selectedKey?: string | null;
  onSelect?: (key: string | null) => void;
  /** Editor mode: add buttons, connecting and removing edges. */
  editable?: boolean;
  className?: string;
};

type StepNodeData = FlowNodeInfo & Callbacks & { editable: boolean };
type StepNode = Node<StepNodeData, 'step'>;
type FlowEdge = Edge<{ editable: boolean; onDisconnect?: Callbacks['onDisconnect'] }, 'removable'>;

const statusBorder: Record<RunStepStatus, string> = {
  pending: '',
  running: 'border-blue-500',
  waiting_for_human: 'border-amber-500',
  done: 'border-emerald-500',
  failed: 'border-destructive',
};

/** Less empty space around the flow on small screens, so the steps stay readable. */
const fitOptions = () => ({ padding: window.innerWidth < 640 ? 0.08 : 0.25, maxZoom: 1 });

/**
 * The steps of a process as a top-to-bottom flow: steps side by side run at the same time, a
 * step below runs after the steps that point to it.
 */
export function FlowGraph(props: Props) {
  return (
    <ReactFlowProvider>
      <FlowCanvas {...props} />
    </ReactFlowProvider>
  );
}

function FlowCanvas({ steps, selectedKey, onSelect, editable = false, className, ...cb }: Props) {
  const { resolved } = useTheme();
  const { fitView } = useReactFlow();

  const nodes = useMemo<StepNode[]>(() => {
    const positions = layout(steps);
    return steps.map((s) => ({
      id: s.key,
      type: 'step',
      position: positions.get(s.key) ?? { x: 0, y: 0 },
      data: { ...s, ...cb, editable },
      selected: s.key === selectedKey,
      deletable: false,
      draggable: false,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    }));
    // The callbacks should be stable (useCallback), or every render rebuilds the nodes.
  }, [steps, selectedKey, editable, cb.onAddBelow, cb.onAddBeside, cb.onConnect, cb.onDisconnect]);

  const byKey = useMemo(() => new Map(steps.map((s) => [s.key, s])), [steps]);
  const edges = useMemo<FlowEdge[]>(
    () =>
      steps.flatMap((s) =>
        s.dependsOn
          .filter((d) => byKey.has(d))
          .map((d) => ({
            id: `${d}->${s.key}`,
            source: d,
            target: s.key,
            type: 'removable' as const,
            deletable: editable,
            animated: byKey.get(d)?.status === 'done' && s.status === 'running',
            data: { editable, onDisconnect: cb.onDisconnect },
          })),
      ),
    [steps, byKey, editable, cb.onDisconnect],
  );

  // Keep the whole flow in view when steps are added or removed.
  const shape = steps.map((s) => `${s.key}:${s.dependsOn.join(',')}`).join('|');
  useEffect(() => {
    const t = setTimeout(() => void fitView({ ...fitOptions(), duration: 200 }), 30);
    return () => clearTimeout(t);
  }, [shape, fitView]);

  // And when the space changes, for example when the step panel opens next to the flow.
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(() => void fitView({ ...fitOptions(), duration: 200 }), 50);
    });
    observer.observe(el);
    return () => {
      clearTimeout(t);
      observer.disconnect();
    };
  }, [fitView]);

  return (
    <div ref={container} className={cn('h-full w-full', className)}>
      <ReactFlow<StepNode, FlowEdge>
        className={editable ? undefined : 'touch-page-scroll'}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        colorMode={resolved}
        fitView
        fitViewOptions={fitOptions()}
        // On touch screens a finger on a read-only flow scrolls the page; the buttons still zoom.
        panOnDrag={editable || !coarsePointer()}
        preventScrolling={editable || !coarsePointer()}
        minZoom={0.3}
        maxZoom={1.5}
        nodesDraggable={false}
        nodesConnectable={editable}
        edgesFocusable={editable}
        deleteKeyCode={editable ? ['Backspace', 'Delete'] : null}
        onNodeClick={(_, node) => onSelect?.(node.id)}
        onPaneClick={() => onSelect?.(null)}
        isValidConnection={(c) => c.source !== c.target}
        onConnect={(c: Connection) => cb.onConnect?.(c.source, c.target)}
        onEdgesDelete={(removed) => removed.forEach((e) => cb.onDisconnect?.(e.source, e.target))}
      >
        <Background gap={16} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}

function StepNodeView({ data, selected }: NodeProps<StepNode>) {
  const { editable } = data;
  return (
    <div
      className={cn(
        'group relative flex h-full w-full flex-col justify-center gap-1 rounded-lg border-2 bg-card px-3 text-card-foreground shadow-sm transition-shadow',
        data.status ? statusBorder[data.status] : 'border-border',
        selected && 'ring-2 ring-primary ring-offset-2 ring-offset-background',
        'cursor-pointer hover:shadow-md',
      )}
    >
      <Handle
        type="target"
        position={Position.Top}
        isConnectable={editable}
        className={cn(!editable && '!opacity-0', editable && '!size-3 !border-2 !bg-background')}
      />
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium">
          {data.number}
        </span>
        <span className="truncate text-sm font-medium" title={data.name}>
          {data.name || 'Untitled step'}
        </span>
        {data.requireHuman ? (
          <UserCheck
            className="ml-auto size-4 shrink-0 text-muted-foreground"
            aria-label="Requires approval"
          />
        ) : null}
      </div>
      {data.status ? <StatusBadge status={data.status} className="self-start" /> : null}
      <Handle
        type="source"
        position={Position.Bottom}
        isConnectable={editable}
        className={cn(!editable && '!opacity-0', editable && '!size-3 !border-2 !bg-primary')}
      />
      {editable ? (
        <>
          <AddButton
            label="Add a step after this one"
            className="-bottom-11 left-1/2 -translate-x-1/2"
            onClick={() => data.onAddBelow?.(data.key)}
            visible={selected}
          />
          <AddButton
            label="Add a step to the left, at the same time"
            className="top-1/2 -left-11 -translate-y-1/2"
            onClick={() => data.onAddBeside?.(data.key, 'left')}
            visible={selected}
          />
          <AddButton
            label="Add a step to the right, at the same time"
            className="top-1/2 -right-11 -translate-y-1/2"
            onClick={() => data.onAddBeside?.(data.key, 'right')}
            visible={selected}
          />
        </>
      ) : null}
    </div>
  );
}

function AddButton({
  label,
  className,
  onClick,
  visible,
}: {
  label: string;
  className: string;
  onClick: () => void;
  visible?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(
        // nodrag/nopan: a click here must not start panning or selecting.
        'nodrag nopan absolute z-10 flex size-7 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm transition-opacity hover:bg-primary hover:text-primary-foreground',
        'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
        visible && 'opacity-100',
        className,
      )}
    >
      <Plus className="size-4" />
    </button>
  );
}

function RemovableEdge({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  selected,
  data,
  markerEnd,
  style,
}: EdgeProps<FlowEdge>) {
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{ ...style, strokeWidth: selected ? 2.5 : 1.5 }}
        interactionWidth={20}
      />
      {data?.editable && selected ? (
        <EdgeLabelRenderer>
          <button
            type="button"
            title="Remove this connection"
            aria-label="Remove this connection"
            onClick={() => data.onDisconnect?.(source, target)}
            className="nodrag nopan pointer-events-auto absolute flex size-6 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm hover:bg-destructive hover:text-white"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            <X className="size-3.5" />
          </button>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

const nodeTypes = { step: StepNodeView };
const edgeTypes = { removable: RemovableEdge };
