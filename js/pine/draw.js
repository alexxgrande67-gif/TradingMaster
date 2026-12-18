// Рисование того, чего нет в обычных рядах Lightweight Charts: коробки, линии, подписи,
// фигуры (plotshape), заливка фона и между линиями. Подключается к ряду как «примитив».

const TEXT_SIZE = { "size.tiny": 9, "size.small": 10, "size.normal": 12, "size.large": 15, "size.huge": 20, "size.auto": 11 };
const SHAPE_SIZE = { "size.tiny": 3, "size.small": 5, "size.normal": 7, "size.large": 10, "size.huge": 14, "size.auto": 6 };

const alphaOf = (c) => {
  const m = /rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/.exec(c || "");
  return m ? Number(m[1]) : c ? 1 : 0;
};

function dash(ctx, style) {
  if (style === "line.style_dashed" || style === "hline.style_dashed") ctx.setLineDash([6, 4]);
  else if (style === "line.style_dotted" || style === "hline.style_dotted") ctx.setLineDash([2, 3]);
  else ctx.setLineDash([]);
}

export class DrawPrimitive {
  constructor() {
    this.model = null;
    this.chart = null;
    this.series = null;
    this.request = null;
    this.views = [
      { zOrder: () => "bottom", renderer: () => ({ draw: (target) => this.paint(target, true) }) },
      { zOrder: () => "top", renderer: () => ({ draw: (target) => this.paint(target, false) }) },
    ];
  }

  attached({ chart, series, requestUpdate }) {
    this.chart = chart;
    this.series = series;
    this.request = requestUpdate;
  }

  detached() {
    this.chart = null;
    this.series = null;
    this.request = null;
  }

  paneViews() { return this.views; }

  updateAllViews() {}

  /** model: { boxes, lines, labels, shapes, bg:[color|null], fills:[{a(i),b(i),colors}], fg } */
  set(model) {
    this.model = model;
    if (this.request) this.request();
  }

  paint(target, bottom) {
    const m = this.model;
    if (!m || !this.chart || !this.series) return;
    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      const ts = this.chart.timeScale();
      const range = ts.getVisibleLogicalRange();
      if (!range) return;
      const env = {
        ctx: context,
        w: mediaSize.width,
        h: mediaSize.height,
        x: (i) => ts.logicalToCoordinate(i),
        y: (p) => this.series.priceToCoordinate(p),
        from: Math.max(0, Math.floor(range.from) - 2),
        to: Math.ceil(range.to) + 2,
        fg: m.fg || "#EBEBF0",
      };
      context.save();
      try {
        if (bottom) {
          paintBackground(env, m);
          paintFills(env, m);
          for (const b of m.boxes || []) paintBox(env, b);
        } else {
          for (const l of m.lines || []) paintLine(env, l);
          for (const s of m.shapes || []) paintShape(env, s);
          for (const l of m.labels || []) paintLabel(env, l);
        }
      } finally {
        context.restore();
      }
    });
  }
}

function paintBackground(e, m) {
  if (!m.bg) return;
  const { ctx } = e;
  const last = Math.min(e.to, m.bg.length - 1);
  for (let i = e.from; i <= last; i += 1) {
    const c = m.bg[i];
    if (!c) continue;
    const x = e.x(i);
    const x2 = e.x(i + 1);
    if (x === null) continue;
    const w = x2 === null ? 6 : Math.max(1, x2 - x);
    ctx.fillStyle = c;
    ctx.fillRect(x - w / 2, 0, w, e.h);
  }
}

function paintFills(e, m) {
  const { ctx } = e;
  for (const f of m.fills || []) {
    const last = Math.min(e.to, f.colors.length - 2);
    for (let i = e.from; i <= last; i += 1) {
      const c = f.colors[i];
      if (!c) continue;
      const a0 = f.a(i);
      const b0 = f.b(i);
      const a1 = f.a(i + 1);
      const b1 = f.b(i + 1);
      if ([a0, b0, a1, b1].some((v) => v === null || v === undefined)) continue;
      const x0 = e.x(i);
      const x1 = e.x(i + 1);
      const ya0 = e.y(a0);
      const yb0 = e.y(b0);
      const ya1 = e.y(a1);
      const yb1 = e.y(b1);
      if ([x0, x1, ya0, yb0, ya1, yb1].some((v) => v === null)) continue;
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.moveTo(x0, ya0);
      ctx.lineTo(x1, ya1);
      ctx.lineTo(x1, yb1);
      ctx.lineTo(x0, yb0);
      ctx.closePath();
      ctx.fill();
    }
  }
}

function paintBox(e, b) {
  const { ctx } = e;
  const xl = e.x(b.left);
  const xr = e.x(b.right);
  const yt = e.y(b.top);
  const yb = e.y(b.bottom);
  if (yt === null || yb === null) return;
  const ext = b.extend || "extend.none";
  let x1 = xl;
  let x2 = xr;
  if (x1 === null || x2 === null) return;
  if (ext === "extend.right" || ext === "extend.both") x2 = Math.max(e.w, x2);
  if (ext === "extend.left" || ext === "extend.both") x1 = Math.min(0, x1);
  const left = Math.min(x1, x2);
  const right = Math.max(x1, x2);
  if (right < 0 || left > e.w) return;
  const top = Math.min(yt, yb);
  const height = Math.abs(yb - yt);
  if (alphaOf(b.bgcolor) > 0) {
    ctx.fillStyle = b.bgcolor;
    ctx.fillRect(left, top, right - left, height);
  }
  if (alphaOf(b.border_color) > 0 && b.border_width > 0) {
    ctx.strokeStyle = b.border_color;
    ctx.lineWidth = b.border_width;
    dash(ctx, b.border_style);
    ctx.strokeRect(left, top, right - left, height);
    ctx.setLineDash([]);
  }
  if (b.text) {
    ctx.fillStyle = b.text_color || e.fg;
    ctx.font = "11px -apple-system, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.fillText(b.text, (left + right) / 2, top + height / 2);
  }
}

function paintLine(e, l) {
  const { ctx } = e;
  let x1 = e.x(l.x1);
  let x2 = e.x(l.x2);
  let y1 = e.y(l.y1);
  let y2 = e.y(l.y2);
  if ([x1, x2, y1, y2].some((v) => v === null)) return;
  const ext = l.extend || "extend.none";
  if (x1 === x2) {
    if (ext === "extend.none") {
      // вертикальная линия
    } else {
      if (ext === "extend.left" || ext === "extend.both") y1 = Math.min(y1, y2) < y1 ? y1 : -1e4;
    }
  } else {
    const k = (y2 - y1) / (x2 - x1);
    const at = (x) => y1 + k * (x - x1);
    const lo = x1 < x2 ? [x1, y1, x2, y2] : [x2, y2, x1, y1];
    let [ax, ay, bx, by] = lo;
    if (ext === "extend.left" || ext === "extend.both") { ay = at(-50); ax = -50; }
    if (ext === "extend.right" || ext === "extend.both") { by = at(e.w + 50); bx = e.w + 50; }
    x1 = ax; y1 = ay; x2 = bx; y2 = by;
  }
  if (alphaOf(l.color) <= 0) return;
  ctx.strokeStyle = l.color;
  ctx.lineWidth = Math.max(1, l.width || 1);
  dash(ctx, l.style);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.setLineDash([]);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function paintLabel(e, l) {
  const { ctx } = e;
  const x = e.x(l.x);
  const y = e.yloc === "yloc.price" || !l.yloc || l.yloc === "yloc.price" ? e.y(l.y) : e.y(l.y);
  if (x === null || y === null) return;
  if (x < -200 || x > e.w + 200) return;
  const style = String(l.style || "").replace("label.style_", "");
  const size = TEXT_SIZE[l.size] || 12;
  ctx.font = `${size}px -apple-system, sans-serif`;
  ctx.textBaseline = "middle";
  const text = String(l.text || "");
  const padX = 6;
  const padY = 4;
  const tw = ctx.measureText(text).width;
  const bw = tw + padX * 2;
  const bh = size + padY * 2;
  const arrow = 5;
  let bx = x - bw / 2;
  let by = y - bh / 2;
  switch (style) {
    case "label_up": by = y + arrow; break;
    case "label_down": by = y - bh - arrow; break;
    case "label_left": bx = x + arrow; break;
    case "label_right": bx = x - bw - arrow; break;
    case "label_lower_left": bx = x; by = y - bh; break;
    case "label_lower_right": bx = x - bw; by = y - bh; break;
    case "label_upper_left": bx = x; by = y; break;
    case "label_upper_right": bx = x - bw; by = y; break;
    default: break;
  }
  const textOnly = style === "none" || style === "text_outline";
  if (!textOnly && alphaOf(l.color) > 0) {
    ctx.fillStyle = l.color;
    roundRect(ctx, bx, by, bw, bh, 3);
    ctx.fill();
    ctx.beginPath();
    if (style === "label_up") { ctx.moveTo(x, y); ctx.lineTo(x - arrow, y + arrow); ctx.lineTo(x + arrow, y + arrow); }
    else if (style === "label_down") { ctx.moveTo(x, y); ctx.lineTo(x - arrow, y - arrow); ctx.lineTo(x + arrow, y - arrow); }
    else if (style === "label_left") { ctx.moveTo(x, y); ctx.lineTo(x + arrow, y - arrow); ctx.lineTo(x + arrow, y + arrow); }
    else if (style === "label_right") { ctx.moveTo(x, y); ctx.lineTo(x - arrow, y - arrow); ctx.lineTo(x - arrow, y + arrow); }
    ctx.fill();
  }
  ctx.fillStyle = l.textcolor || e.fg;
  ctx.textAlign = "center";
  ctx.fillText(text, bx + bw / 2, by + bh / 2 + 0.5);
}

function paintShape(e, s) {
  const { ctx } = e;
  const x = e.x(s.bar);
  if (x === null || x < -20 || x > e.w + 20) return;
  const r = SHAPE_SIZE[s.size] || 5;
  const loc = s.loc;
  let y;
  const kind = String(s.shape || "").replace("shape.", "");
  const wantsText = kind === "labelup" || kind === "labeldown" || kind === "char";
  const gap = r + 4 + (wantsText ? 6 : 0);
  if (loc === "location.abovebar") { const yy = e.y(s.hi); y = yy === null ? null : yy - gap; }
  else if (loc === "location.belowbar") { const yy = e.y(s.lo); y = yy === null ? null : yy + gap; }
  else if (loc === "location.top") y = gap;
  else if (loc === "location.bottom") y = e.h - gap;
  else y = s.price === null ? null : e.y(s.price);
  if (y === null) return;
  const color = s.color || "rgba(41,98,255,1)";
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  switch (kind) {
    case "triangleup": case "arrowup":
      ctx.moveTo(x, y - r); ctx.lineTo(x + r, y + r); ctx.lineTo(x - r, y + r); ctx.closePath(); ctx.fill(); break;
    case "triangledown": case "arrowdown":
      ctx.moveTo(x, y + r); ctx.lineTo(x + r, y - r); ctx.lineTo(x - r, y - r); ctx.closePath(); ctx.fill(); break;
    case "circle": ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); break;
    case "square": ctx.fillRect(x - r, y - r, r * 2, r * 2); break;
    case "diamond":
      ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath(); ctx.fill(); break;
    case "cross":
      ctx.moveTo(x - r, y); ctx.lineTo(x + r, y); ctx.moveTo(x, y - r); ctx.lineTo(x, y + r); ctx.stroke(); break;
    case "labelup": case "labeldown": case "char": break;
    default:
      ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r); ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r); ctx.stroke();
  }
  if (s.text) {
    ctx.font = "10px -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (kind === "labelup" || kind === "labeldown") {
      const tw = ctx.measureText(s.text).width + 8;
      ctx.fillStyle = color;
      roundRect(ctx, x - tw / 2, y - 8, tw, 16, 3);
      ctx.fill();
      ctx.fillStyle = s.textcolor || "rgba(255,255,255,1)";
      ctx.fillText(s.text, x, y);
    } else {
      ctx.fillStyle = s.textcolor || (kind === "char" ? color : e.fg);
      const dy = kind === "char" ? 0 : loc === "location.belowbar" || loc === "location.bottom" ? r + 8 : -(r + 8);
      ctx.fillText(s.text, x, y + dy);
    }
  }
}
