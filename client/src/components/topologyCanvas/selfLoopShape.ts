import { AbstractCanvas2D, RectangleShape, ShapeRegistry } from "@maxgraph/core";

interface SelfLoopStyleProps {
  selfLoopColor?: string;
  selfLoopDashed?: string | boolean;
  selfLoopX?: number | string;
  selfLoopY?: number | string;
  selfLoopSize?: number | string;
}

function resolveLoopGeometry(
  st: SelfLoopStyleProps,
  x: number,
  y: number,
  w: number,
  h: number,
): { ox: number; oy: number; s: number; color: string; dashed: boolean } {
  const parsedSize = Number(st.selfLoopSize);
  const iconSize =
    Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : h >= 80 ? 17 : 15;
  const parsedX = Number(st.selfLoopX);
  const parsedY = Number(st.selfLoopY);
  return {
    ox: Number.isFinite(parsedX) ? x + parsedX : x + w - iconSize - 8,
    oy: Number.isFinite(parsedY) ? y + parsedY : y + 8,
    s: iconSize / 24,
    color: st.selfLoopColor ?? "#3b82f6",
    dashed:
      st.selfLoopDashed === true ||
      st.selfLoopDashed === "1" ||
      st.selfLoopDashed === "true",
  };
}

/**
 * In-box self-loop shape drawing the Lucide `RotateCcw` circular arrow in
 * unscaled world units.
 */
class SelfLoopRectangleShape extends RectangleShape {
  paintBackground(
    c: AbstractCanvas2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    super.paintBackground(c, x, y, w, h);
    const { ox, oy, s, color, dashed } = resolveLoopGeometry(
      (this.style ?? {}) as SelfLoopStyleProps,
      x,
      y,
      w,
      h,
    );
    const px = (vx: number) => ox + vx * s;
    const py = (vy: number) => oy + vy * s;

    c.save();
    c.setStrokeColor(color);
    c.setFillColor("none");
    c.setStrokeWidth(Math.max(1.55, 2.15 * s));
    c.setLineCap("round");
    c.setLineJoin("round");
    c.setDashed(dashed);

    c.begin();
    c.moveTo(px(3), py(12));
    c.arcTo(9 * s, 9 * s, 0, true, false, px(12), py(3));
    c.arcTo(9.74 * s, 9.74 * s, 0, false, false, px(5.26), py(5.74));
    c.lineTo(px(3), py(8));
    c.stroke();

    c.setDashed(false);
    c.begin();
    c.moveTo(px(3), py(3));
    c.lineTo(px(3), py(8));
    c.lineTo(px(8), py(8));
    c.stroke();
    c.restore();
  }
}

let registered = false;

export function registerSelfLoopShape(): void {
  if (registered) return;
  registered = true;
  ShapeRegistry.add("selfLoopRectangle", SelfLoopRectangleShape as never);
}
