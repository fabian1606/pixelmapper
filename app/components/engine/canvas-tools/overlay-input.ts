/**
 * Small input predicates of the effect canvas overlay (pure, testable).
 */
import type { ToolId } from '~/utils/effects/editor-state';
import type { MotionGestureTool } from './motion-gestures';

/** Motion tools that create a segment with a canvas gesture. */
const GESTURE_TOOLS: readonly string[] = ['arrow', 'point', 'rotate', 'pattern'] satisfies MotionGestureTool[];

/** Whether `tool` arms a canvas creation gesture. */
export function isMotionGestureTool(tool: ToolId): tool is MotionGestureTool {
  return GESTURE_TOOLS.includes(tool);
}

/** Whether a key event comes from a text field (keys there are not canvas shortcuts). */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable === true;
}
