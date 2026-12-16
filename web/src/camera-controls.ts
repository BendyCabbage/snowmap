// Map-style camera navigation over the terrain, in the manner of a 3D web map:
//   - drag (one finger) grabs the ground and moves the map, so the point under the cursor stays under it
//   - right-drag, Ctrl/Shift-drag or a two-finger twist/drag rotates and tilts around the point under the cursor
//   - scroll or pinch zooms towards the point under the cursor
//   - double-click/double-tap flies to the point
//   - arrows/WASD move, Q/E rotate, R/F tilt, +/- zoom
//
// The view is kept as a pivot on the ground with a heading, tilt and distance. After every move the pivot
// is re-anchored to the ground at the centre of the screen. The camera stays where it is, but rotating with
// the keyboard or compass then turns around whatever is in the middle of the view.

import * as THREE from "three";

export interface GroundQuery {
  /** Terrain surface under the screen point (NDC), or null if the ray misses. */
  raycast(ndc: THREE.Vector2): THREE.Vector3 | null;
  /** Terrain height at world x/z, or null off the map. */
  heightAt(x: number, z: number): number | null;
  /** Half-width (x) and half-depth (z) of the map in world units. */
  halfExtent: { x: number; z: number };
}

export interface ViewState {
  pivot: THREE.Vector3;
  heading: number; // radians; 0 looks north, π/2 looks west
  tilt: number; // radians from straight down
  distance: number;
}

const MIN_TILT = 0;
const MAX_TILT = Math.PI * 0.47;
const MIN_RANGE = 120; // closest the camera gets to the point it zooms towards
const MAX_DISTANCE = 18000;
const GROUND_CLEARANCE = 40;
const DRAG_THRESHOLD = 5; // px of movement that turns a press into a drag
const DOUBLE_TAP_MS = 350;
const ROTATE_SPEED = Math.PI / 400; // radians per pixel
const FLY_MS = 700;

type Gesture =
  | { kind: "pan"; grab: THREE.Vector3 }
  | { kind: "orbit"; around: THREE.Vector3 }
  | { kind: "touch2"; around: THREE.Vector3; dist: number; angle: number; midY: number };

interface Flight {
  from: ViewState;
  to: ViewState;
  start: number;
}

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const wrapAngle = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

export class TerrainCameraControls {
  /** Called whenever the camera moved and the scene needs rendering. */
  onChange: () => void = () => {};
  /** A press and release without dragging: a click or tap on the map. */
  onTap: (ndc: THREE.Vector2) => void = () => {};

  readonly view: ViewState;

  private camera: THREE.PerspectiveCamera;
  private el: HTMLElement;
  private ground: GroundQuery;
  private pointers = new Map<number, { x: number; y: number; startX: number; startY: number }>();
  private gesture: Gesture | null = null;
  private dragged = false;
  private lastTap = { time: 0, x: 0, y: 0 };
  private flight: Flight | null = null;
  private keys = new Set<string>();
  private lastFrame = 0;
  private panVelocity = new THREE.Vector3(); // world units per ms, for a fling after a drag
  private lastPanMove = { time: 0, pivot: new THREE.Vector3() };
  private pendingZoom: { around: THREE.Vector3; amount: number } | null = null;

  constructor(camera: THREE.PerspectiveCamera, el: HTMLElement, ground: GroundQuery, initial: ViewState) {
    this.camera = camera;
    this.el = el;
    this.ground = ground;
    this.view = { ...initial, pivot: initial.pivot.clone() };
    this.camera.rotation.order = "YXZ";
    this.apply();
    this.bind();
  }

  /** Smoothly move the view to centre on a ground point, closing in if far away. */
  flyTo(point: THREE.Vector3, distance = Math.min(this.view.distance, 2500)): void {
    this.flyToView({ ...this.view, pivot: point.clone(), distance });
  }

  /** Smoothly turn the view to face north, keeping tilt and position. */
  faceNorth(): void {
    this.flyToView({ ...this.view, pivot: this.view.pivot.clone(), heading: 0 });
  }

  /** Zoom towards the middle of the view: negative steps in, positive out. */
  zoomBy(steps: number): void {
    this.flight = null;
    this.pendingZoom = { around: this.view.pivot.clone(), amount: (this.pendingZoom?.amount ?? 0) + steps * 0.5 };
  }

  flyToView(to: ViewState): void {
    this.stopMotion();
    const from = { ...this.view, pivot: this.view.pivot.clone() };
    // Turn the short way round.
    const target = { ...to, heading: from.heading + wrapAngle(to.heading - from.heading) };
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      Object.assign(this.view, target);
      this.apply();
      return;
    }
    this.flight = { from, to: target, start: performance.now() };
  }

  /** Advance animations, key movement and fling. Call once per frame. */
  update(now: number): void {
    const dt = this.lastFrame ? Math.min(now - this.lastFrame, 50) : 16;
    this.lastFrame = now;

    if (this.flight) {
      const { from, to, start } = this.flight;
      const t = Math.min(1, (now - start) / FLY_MS);
      const k = ease(t);
      this.view.pivot.lerpVectors(from.pivot, to.pivot, k);
      this.view.heading = from.heading + (to.heading - from.heading) * k;
      this.view.tilt = from.tilt + (to.tilt - from.tilt) * k;
      this.view.distance = Math.exp(Math.log(from.distance) + (Math.log(to.distance) - Math.log(from.distance)) * k);
      if (t >= 1) {
        this.flight = null;
        this.view.heading = wrapAngle(this.view.heading);
      }
      this.apply();
      return;
    }

    if (this.pendingZoom) {
      // Ease wheel steps in over a few frames rather than jumping.
      const step = Math.abs(this.pendingZoom.amount) < 0.002 ? this.pendingZoom.amount : this.pendingZoom.amount * 0.3;
      this.pendingZoom.amount -= step;
      this.zoomAround(this.pendingZoom.around, Math.exp(step));
      if (this.pendingZoom.amount === 0) this.pendingZoom = null;
      this.apply();
      this.reanchor();
    }

    if (!this.gesture && this.panVelocity.lengthSq() > 1e-8) {
      this.view.pivot.addScaledVector(this.panVelocity, dt);
      this.panVelocity.multiplyScalar(Math.pow(0.992, dt));
      if (this.panVelocity.length() < this.view.distance * 1e-5) this.panVelocity.set(0, 0, 0);
      this.apply();
      if (this.panVelocity.lengthSq() === 0) this.reanchor();
    }

    if (this.keys.size) this.applyKeys(dt);
  }

  private stopMotion(): void {
    this.flight = null;
    this.pendingZoom = null;
    this.panVelocity.set(0, 0, 0);
  }

  // ---- geometry --------------------------------------------------------------------------------------

  /** Place the camera from the view state, keeping the pivot on the map and the camera above ground. */
  private apply(): void {
    const v = this.view;
    const { x: hx, z: hz } = this.ground.halfExtent;
    v.pivot.x = THREE.MathUtils.clamp(v.pivot.x, -hx, hx);
    v.pivot.z = THREE.MathUtils.clamp(v.pivot.z, -hz, hz);
    v.tilt = THREE.MathUtils.clamp(v.tilt, MIN_TILT, MAX_TILT);

    // Look more steeply down until the camera clears the ground.
    for (let i = 0; i < 60; i++) {
      this.placeCamera();
      const p = this.camera.position;
      const g = this.ground.heightAt(p.x, p.z);
      if (g === null || p.y >= g + GROUND_CLEARANCE || v.tilt <= MIN_TILT) break;
      v.tilt = Math.max(MIN_TILT, v.tilt - 0.02);
    }
    this.camera.updateMatrixWorld();
    this.onChange();
  }

  private placeCamera(): void {
    const { pivot, heading, tilt, distance } = this.view;
    const s = Math.sin(tilt);
    this.camera.position.set(
      pivot.x + distance * s * Math.sin(heading),
      pivot.y + distance * Math.cos(tilt),
      pivot.z + distance * s * Math.cos(heading),
    );
    this.camera.rotation.set(tilt - Math.PI / 2, heading, 0);
  }

  /**
   * Move the pivot to the ground at the centre of the screen without moving the camera, so that the
   * next rotation or zoom turns around what the user is looking at.
   */
  private reanchor(): void {
    this.camera.updateMatrixWorld();
    const hit = this.ground.raycast(new THREE.Vector2(0, 0));
    if (!hit) return;
    const d = hit.distanceTo(this.camera.position);
    if (d < 1) return;
    this.view.pivot.copy(hit);
    this.view.distance = d;
  }

  /** Scale the camera's distance to a ground point by `factor`, moving straight towards or away from it. */
  private zoomAround(around: THREE.Vector3, factor: number): void {
    const range = this.camera.position.distanceTo(around);
    let f = factor;
    if (range * f < MIN_RANGE) f = Math.min(1, MIN_RANGE / range);
    if (this.view.distance * f > MAX_DISTANCE) f = Math.max(1, MAX_DISTANCE / this.view.distance);
    if (f === 1) return;
    this.view.pivot.sub(around).multiplyScalar(f).add(around);
    this.view.distance *= f;
  }

  /** Rotate the whole view rigidly around a ground point: heading about the vertical, tilt about the screen's horizontal. */
  private orbitAround(around: THREE.Vector3, dHeading: number, dTilt: number): void {
    const v = this.view;
    const tilt = THREE.MathUtils.clamp(v.tilt + dTilt, MIN_TILT, MAX_TILT);
    dTilt = tilt - v.tilt;
    const rel = v.pivot.clone().sub(around);
    if (dTilt) {
      const right = new THREE.Vector3(Math.cos(v.heading), 0, -Math.sin(v.heading));
      rel.applyAxisAngle(right, dTilt);
      v.tilt = tilt;
    }
    if (dHeading) {
      rel.applyAxisAngle(new THREE.Vector3(0, 1, 0), dHeading);
      v.heading = wrapAngle(v.heading + dHeading);
    }
    v.pivot.copy(around).add(rel);
  }

  private ndc(clientX: number, clientY: number): THREE.Vector2 {
    const r = this.el.getBoundingClientRect();
    return new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  }

  /** Where a screen ray meets the horizontal plane at height y. */
  private onPlane(ndc: THREE.Vector2, y: number): THREE.Vector3 | null {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    return ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -y), new THREE.Vector3());
  }

  /** The ground under a screen point, or failing that the pivot's height plane, or the pivot itself. */
  private groundAt(ndc: THREE.Vector2): THREE.Vector3 {
    return this.ground.raycast(ndc) ?? this.onPlane(ndc, this.view.pivot.y) ?? this.view.pivot.clone();
  }

  // ---- input ------------------------------------------------------------------------------------------

  private bind(): void {
    const el = this.el;
    el.style.touchAction = "none";
    el.addEventListener("pointerdown", this.onPointerDown);
    el.addEventListener("pointermove", this.onPointerMove);
    el.addEventListener("pointerup", this.onPointerUp);
    el.addEventListener("pointercancel", this.onPointerUp);
    el.addEventListener("wheel", this.onWheel, { passive: false });
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", (e) => this.keys.delete(e.code));
    window.addEventListener("blur", () => this.keys.clear());
  }

  private onPointerDown = (e: PointerEvent): void => {
    // Take keyboard focus back from the date slider or a button so the movement keys work on the map.
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) document.activeElement.blur();
    this.el.setPointerCapture(e.pointerId);
    this.stopMotion();
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY });
    if (this.pointers.size === 1) {
      this.dragged = false;
      const orbit = e.button === 2 || e.ctrlKey || e.shiftKey || e.metaKey;
      const at = this.groundAt(this.ndc(e.clientX, e.clientY));
      this.gesture = orbit ? { kind: "orbit", around: at } : { kind: "pan", grab: at };
      this.lastPanMove = { time: performance.now(), pivot: this.view.pivot.clone() };
    } else if (this.pointers.size === 2) {
      this.dragged = true; // a second finger never ends in a tap
      this.gesture = this.startTouch2();
    }
  };

  private startTouch2(): Gesture {
    const [a, b] = [...this.pointers.values()];
    const mid = this.ndc((a.x + b.x) / 2, (a.y + b.y) / 2);
    return {
      kind: "touch2",
      around: this.groundAt(mid),
      dist: Math.hypot(b.x - a.x, b.y - a.y),
      angle: Math.atan2(b.y - a.y, b.x - a.x),
      midY: (a.y + b.y) / 2,
    };
  }

  private onPointerMove = (e: PointerEvent): void => {
    const p = this.pointers.get(e.pointerId);
    if (!p || !this.gesture) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (!this.dragged && Math.hypot(e.clientX - p.startX, e.clientY - p.startY) <= DRAG_THRESHOLD) return;
    this.dragged = true;

    const g = this.gesture;
    if (g.kind === "pan") {
      // Slide the map horizontally so the grabbed point sits under the pointer again.
      const now = this.onPlane(this.ndc(e.clientX, e.clientY), g.grab.y);
      if (!now) return;
      const shift = g.grab.clone().sub(now).setY(0);
      // A pointer near the horizon maps to a far-off point: cap the step so the map does not leap away.
      const cap = this.view.distance * 0.25;
      if (shift.length() > cap) shift.setLength(cap);
      this.view.pivot.add(shift);
      this.apply();
      const t = performance.now();
      if (t - this.lastPanMove.time > 0) {
        const v = this.view.pivot.clone().sub(this.lastPanMove.pivot).divideScalar(t - this.lastPanMove.time);
        this.panVelocity.lerp(v, 0.5);
      }
      this.lastPanMove = { time: t, pivot: this.view.pivot.clone() };
    } else if (g.kind === "orbit") {
      this.orbitAround(g.around, -dx * ROTATE_SPEED, -dy * ROTATE_SPEED);
      this.apply();
    } else if (g.kind === "touch2" && this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const midY = (a.y + b.y) / 2;
      if (dist > 0 && g.dist > 0) this.zoomAround(g.around, g.dist / dist);
      this.orbitAround(g.around, wrapAngle(angle - g.angle), -(midY - g.midY) * ROTATE_SPEED);
      Object.assign(g, { dist, angle, midY });
      this.apply();
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    this.pointers.delete(e.pointerId);
    if (this.el.hasPointerCapture(e.pointerId)) this.el.releasePointerCapture(e.pointerId);

    if (this.pointers.size === 1) {
      // Lifting one of two fingers: carry on panning with the other, without a jump.
      const [rest] = [...this.pointers.values()];
      this.gesture = { kind: "pan", grab: this.groundAt(this.ndc(rest.x, rest.y)) };
      this.panVelocity.set(0, 0, 0);
      return;
    }
    if (this.pointers.size > 0) return;

    const g = this.gesture;
    this.gesture = null;
    if (!this.dragged && e.type === "pointerup") {
      this.tap(e);
      return;
    }
    // Only fling if the pointer was still moving when released.
    if (g?.kind !== "pan" || performance.now() - this.lastPanMove.time > 60) this.panVelocity.set(0, 0, 0);
    this.reanchor();
  };

  private tap(e: PointerEvent): void {
    const ndc = this.ndc(e.clientX, e.clientY);
    const now = performance.now();
    const t = this.lastTap;
    const double = now - t.time < DOUBLE_TAP_MS && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 20;
    this.lastTap = double ? { time: 0, x: 0, y: 0 } : { time: now, x: e.clientX, y: e.clientY };
    if (double) {
      const hit = this.ground.raycast(ndc);
      if (hit) this.flyTo(hit);
    } else {
      this.onTap(ndc);
    }
  }

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.flight = null;
    this.panVelocity.set(0, 0, 0);
    // Normalise lines/pages to pixels; pinch on a trackpad arrives as ctrl+wheel with small deltas.
    const px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
    const amount = px * (e.ctrlKey ? 0.01 : 0.0015);
    const around = this.groundAt(this.ndc(e.clientX, e.clientY));
    const prev = this.pendingZoom;
    // Keep zooming towards the same spot while the wheel keeps turning the same way.
    this.pendingZoom = {
      around: prev && Math.sign(prev.amount) === Math.sign(amount) ? prev.around : around,
      amount: (prev && Math.sign(prev.amount) === Math.sign(amount) ? prev.amount : 0) + amount,
    };
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Leave keys to form controls (the date slider uses the arrows).
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest("input, select, textarea, [contenteditable]")) return;
    const handled = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE", "KeyR", "KeyF", "Equal", "Minus", "NumpadAdd", "NumpadSubtract"];
    if (!handled.includes(e.code)) return;
    e.preventDefault();
    this.flight = null;
    this.panVelocity.set(0, 0, 0);
    this.keys.add(e.code);
  };

  private applyKeys(dt: number): void {
    const k = (...codes: string[]) => codes.some((c) => this.keys.has(c));
    const v = this.view;
    const move = v.distance * 0.0009 * dt;
    const fwd = (k("ArrowUp", "KeyW") ? 1 : 0) - (k("ArrowDown", "KeyS") ? 1 : 0);
    const side = (k("ArrowRight", "KeyD") ? 1 : 0) - (k("ArrowLeft", "KeyA") ? 1 : 0);
    const turn = (k("KeyE") ? 1 : 0) - (k("KeyQ") ? 1 : 0);
    const tilt = (k("KeyR") ? 1 : 0) - (k("KeyF") ? 1 : 0);
    const zoom = (k("Minus", "NumpadSubtract") ? 1 : 0) - (k("Equal", "NumpadAdd") ? 1 : 0);
    if (fwd || side) {
      v.pivot.x += (-Math.sin(v.heading) * fwd + Math.cos(v.heading) * side) * move;
      v.pivot.z += (-Math.cos(v.heading) * fwd - Math.sin(v.heading) * side) * move;
    }
    if (turn || tilt) this.orbitAround(v.pivot.clone(), turn * 0.0018 * dt, tilt * 0.0012 * dt);
    if (zoom) this.zoomAround(v.pivot.clone(), Math.exp(zoom * 0.002 * dt));
    this.apply();
    this.reanchor();
  }
}
