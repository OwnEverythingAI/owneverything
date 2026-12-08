import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useMemo, type ReactNode } from "react";

export interface SortableListProps<TItem> {
  items: readonly TItem[];
  getId: (item: TItem) => string;
  onReorder: (
    nextItems: TItem[],
    move: {
      activeId: string;
      overId: string;
      fromIndex: number;
      toIndex: number;
    },
  ) => void;
  renderItem: (
    item: TItem,
    ctx: {
      index: number;
      isDragging: boolean;
      dragHandleProps: Record<string, unknown>;
    },
  ) => ReactNode;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function reorderByIds<T>(
  items: readonly T[],
  getId: (item: T) => string,
  activeId: string,
  overId: string,
): { items: T[]; fromIndex: number; toIndex: number } | null {
  if (activeId === overId) return null;
  const fromIndex = items.findIndex((item) => getId(item) === activeId);
  const toIndex = items.findIndex((item) => getId(item) === overId);
  if (fromIndex < 0 || toIndex < 0) return null;
  return {
    items: arrayMove([...items], fromIndex, toIndex),
    fromIndex,
    toIndex,
  };
}

function SortableRow<TItem>({
  id,
  item,
  index,
  disabled,
  renderItem,
}: {
  id: string;
  item: TItem;
  index: number;
  disabled: boolean;
  renderItem: SortableListProps<TItem>["renderItem"];
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const dragHandleProps: Record<string, unknown> = disabled
    ? {}
    : { ...attributes, ...listeners };

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={
        isDragging ? "oe-sortable-item is-dragging" : "oe-sortable-item"
      }
    >
      {renderItem(item, { index, isDragging, dragHandleProps })}
    </li>
  );
}

export function SortableList<TItem>({
  items,
  getId,
  onReorder,
  renderItem,
  disabled = false,
  ariaLabel,
  className,
}: SortableListProps<TItem>) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const ids = useMemo(() => items.map(getId), [items, getId]);

  function handleDragEnd(event: DragEndEvent) {
    if (disabled || !event.over) return;
    const activeId = String(event.active.id);
    const overId = String(event.over.id);
    const moved = reorderByIds(items, getId, activeId, overId);
    if (!moved) return;
    onReorder(moved.items, {
      activeId,
      overId,
      fromIndex: moved.fromIndex,
      toIndex: moved.toIndex,
    });
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul
          className={
            className ? `oe-sortable-list ${className}` : "oe-sortable-list"
          }
          aria-label={ariaLabel}
        >
          {items.map((item, index) => {
            const id = getId(item);
            return (
              <SortableRow
                key={id}
                id={id}
                item={item}
                index={index}
                disabled={disabled}
                renderItem={renderItem}
              />
            );
          })}
        </ul>
      </SortableContext>
    </DndContext>
  );
}
