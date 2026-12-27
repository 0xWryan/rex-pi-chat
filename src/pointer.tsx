import {Box, measureElement, type DOMElement} from 'ink';
import {createContext, useCallback, useContext, useRef, type ComponentPropsWithoutRef} from 'react';

export type Point = {x: number; y: number};
type Press = (point: Point) => void;
type Scope = 'main' | 'dialog';
export const LAYER = {main: 0, popup: 10, dialog: 20} as const;
type Target = {scope: Scope; press: Press; layer?: number};

export class Pointer {
  private readonly targets = new Map<DOMElement, Target>();

  add(node: DOMElement, target: Target): () => void {
    this.targets.set(node, target);
    return () => {
      this.targets.delete(node);
    };
  }

  press(point: Point, scope: Scope, minLayer = -Infinity): boolean {
    let hit: {target: Target; local: Point; layer: number; area: number} | undefined;
    for (const [node, target] of this.targets) {
      if (target.scope !== scope || !node.yogaNode || node.isHidden) continue;
      const layer = target.layer ?? 0;
      if (layer < minLayer) continue;
      const {x, y, width, height} = measureElement(node);
      const local = {x: point.x - x, y: point.y - y};
      if (local.x < 0 || local.x >= width || local.y < 0 || local.y >= height) continue;
      const area = width * height;
      if (!hit || layer > hit.layer || (layer === hit.layer && hit.area >= area)) {
        hit = {target, local, layer, area};
      }
    }
    if (!hit) return false;
    hit.target.press(hit.local);
    return true;
  }
}

export const PointerContext = createContext<Pointer | undefined>(undefined);

export function HitBox({
  onPress,
  scope = 'main',
  layer = 0,
  ...props
}: ComponentPropsWithoutRef<typeof Box> & {
  onPress?: Press;
  scope?: Scope;
  layer?: number;
}) {
  const pointer = useContext(PointerContext);
  const handler = useRef(onPress);
  handler.current = onPress;
  const enabled = Boolean(onPress);
  const register = useCallback(
    (node: DOMElement | null) => {
      if (node && pointer && enabled) {
        return pointer.add(node, {scope, layer, press: (point) => handler.current?.(point)});
      }
    },
    [pointer, scope, layer, enabled],
  );
  return <Box {...props} ref={register} />;
}
