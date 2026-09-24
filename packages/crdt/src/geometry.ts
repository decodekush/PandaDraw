/**
 * Ramer-Douglas-Peucker polyline decimation over flat `[x0, y0, x1, y1, ...]` arrays.
 * Reduces dense freehand pointer point logs while guaranteeing maximum perpendicular
 * deviation stays within `epsilon` world units.
 */
export function simplifyPolyline(
  points: readonly number[],
  epsilon = 1.5
): number[] {
  const count = Math.floor(points.length / 2);
  if (count <= 2 || epsilon <= 0) {
    return [...points];
  }

  const keep = new Uint8Array(count);
  keep[0] = 1;
  keep[count - 1] = 1;
  const epsSq = epsilon * epsilon;

  const stack: Array<[number, number]> = [[0, count - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;

    const ax = points[start * 2]!;
    const ay = points[start * 2 + 1]!;
    const bx = points[end * 2]!;
    const by = points[end * 2 + 1]!;

    let maxDistSq = 0;
    let splitIdx = -1;

    for (let i = start + 1; i < end; i++) {
      const px = points[i * 2]!;
      const py = points[i * 2 + 1]!;
      const distSq = perpDistanceSq(px, py, ax, ay, bx, by);
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        splitIdx = i;
      }
    }

    if (maxDistSq > epsSq && splitIdx !== -1) {
      keep[splitIdx] = 1;
      stack.push([start, splitIdx], [splitIdx, end]);
    }
  }

  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    if (keep[i]) {
      out.push(points[i * 2]!, points[i * 2 + 1]!);
    }
  }
  return out;
}

function perpDistanceSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const vx = px - ax;
    const vy = py - ay;
    return vx * vx + vy * vy;
  }
  const num = dy * px - dx * py + bx * ay - by * ax;
  return (num * num) / lenSq;
}
