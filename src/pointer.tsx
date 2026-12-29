import {Box, measureElement, type DOMElement} from 'ink';
import {createContext, useCallback, useContext, useRef, type ComponentPropsWithoutRef} from 'react';

export type Point = {x: number; y: number};
type Press = (point: Point) => void;
type Scope = 'main' | 'dialog';
export const LAYER = {main: 0, popup: 10, dialog: 20} as const;
type Target = {scope: Scope; press: Press; layer?: number; hitId?: string};

export class Pointer {
  private readonly targets = new Map<DOMElement, Target>();

  add(node: DOMElement, target: Target): () => void {
    this.targets.set(node, target);
    return () => {
      this.targets.delete(node);
    };
  }

  hit(point: Point, scope: Scope, minLayer = -Infinity): {target: Target; local: Point} | undefined {
    let best: {target: Target; local: Point; layer: number; area: number} | undefined;
    for (const [node, target] of this.targets) {
      if (target.scope !== scope || !node.yogaNode || node.isHidden) continue;
      const layer = target.layer ?? 0;
      if (layer < minLayer) continue;
      const {x, y, width, height} = measureElement(node);
      const local = {x: point.x - x, y: point.y - y};
      if (local.x < 0 || local.x >= width || local.y < 0 || local.y >= height) continue;
      const area = width * height;
      if (!best || layer > best.layer || (layer === best.layer && best.area >= area)) {
        best = {target, local, layer, area};
      }
    }
    return best ? {target: best.target, local: best.local} : undefined;
  }

  press(point: Point, scope: Scope, minLayer = -Infinity): boolean {
    const found = this.hit(point, scope, minLayer);
    if (!found) return false;
    found.target.press(found.local);
    return true;
  }
}

export const PointerContext = createContext<Pointer | undefined>(undefined);

export function HitBox({
  onPress,
  scope = 'main',
  layer = 0,
  hitId,
  ...props
}: ComponentPropsWithoutRef<typeof Box> & {
  onPress?: Press;
  scope?: Scope;
  layer?: number;
  hitId?: string;
}) {
  const pointer = useContext(PointerContext);
  const handler = useRef(onPress);
  handler.current = onPress;
  const enabled = Boolean(onPress);
  const register = useCallback(
    (node: DOMElement | null) => {
      if (node && pointer && enabled) {
        return pointer.add(node, {scope, layer, hitId, press: (point) => handler.current?.(point)});
      }
    },
    [pointer, scope, layer, hitId, enabled],
  );
  return <Box {...props} ref={register} />;
}
