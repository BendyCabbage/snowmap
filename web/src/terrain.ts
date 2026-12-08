// three.js terrain: a heightfield mesh draped with the aerial photo, a per-cell data overlay
// and a fixed north-west hillshade, plus station labels and click picking.

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import type { Terrain } from "./data.ts";

export interface PickedCell {
  x: number; // column
  y: number; // row, north first
  cell: number;
}

const VERTICAL_EXAGGERATION = 1.0;

const vertexShader = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormal;
  void main() {
    vUv = uv;
    vNormal = normal;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  uniform sampler2D imagery;
  uniform sampler2D overlay;
  uniform vec3 sunDir;
  uniform float photoDim;
  varying vec2 vUv;
  varying vec3 vNormal;
  void main() {
    vec3 n = normalize(vNormal);
    float lambert = max(dot(n, sunDir), 0.0);
    float shade = 0.45 + 0.75 * lambert;
    vec3 photo = texture2D(imagery, vUv).rgb;
    // Desaturate and lighten the summer photo so data colours read clearly on top of it.
    float grey = dot(photo, vec3(0.299, 0.587, 0.114));
    photo = mix(photo, vec3(grey) * 0.6 + 0.4, photoDim);
    vec4 ov = texture2D(overlay, vUv);
    vec3 base = mix(photo, ov.rgb, ov.a) * shade;
    gl_FragColor = vec4(base, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export class TerrainView {
  readonly overlayData: Uint8Array;
  onPick: (p: PickedCell) => void = () => {};

  private renderer: THREE.WebGLRenderer;
  private labels: CSS2DRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private overlayTex: THREE.DataTexture;
  private material: THREE.ShaderMaterial;
  private marker: CSS2DObject;
  private needsRender = true;
  private container: HTMLElement;
  private t: Terrain;

  constructor(container: HTMLElement, t: Terrain, imagery: THREE.Texture) {
    this.container = container;
    this.t = t;
    const { width: w, height: h, resolution: res, minElevation } = t.meta;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = "label-layer";
    container.appendChild(this.labels.domElement);

    this.camera = new THREE.PerspectiveCamera(38, 1, 10, 60000);
    // Start south-east of Davos looking north-west up towards Weissfluhjoch.
    this.camera.position.set(4200, 3600, 5200);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(-400, 700, -300);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.minDistance = 400;
    this.controls.maxDistance = 16000;
    this.controls.addEventListener("change", () => (this.needsRender = true));

    // Geometry: one vertex per grid cell centre.
    const pos = new Float32Array(w * h * 3);
    const uv = new Float32Array(w * h * 2);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const z = t.dem[i];
        pos[i * 3] = (x + 0.5) * res - (w * res) / 2;
        pos[i * 3 + 1] = (Number.isFinite(z) ? z - minElevation : 0) * VERTICAL_EXAGGERATION;
        pos[i * 3 + 2] = (y + 0.5) * res - (h * res) / 2; // +z is south
        uv[i * 2] = (x + 0.5) / w;
        uv[i * 2 + 1] = 1 - (y + 0.5) / h;
      }
    }
    const index = new Uint32Array((w - 1) * (h - 1) * 6);
    let k = 0;
    for (let y = 0; y < h - 1; y++) {
      for (let x = 0; x < w - 1; x++) {
        const a = y * w + x;
        const b = a + 1;
        const c = a + w;
        const d = c + 1;
        index[k++] = a; index[k++] = c; index[k++] = b;
        index[k++] = b; index[k++] = c; index[k++] = d;
      }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geom.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geom.setIndex(new THREE.BufferAttribute(index, 1));
    geom.computeVertexNormals();

    this.overlayData = new Uint8Array(w * h * 4);
    this.overlayTex = new THREE.DataTexture(this.overlayData, w, h, THREE.RGBAFormat);
    this.overlayTex.colorSpace = THREE.SRGBColorSpace;
    this.overlayTex.magFilter = THREE.NearestFilter;
    this.overlayTex.needsUpdate = true;

    imagery.colorSpace = THREE.SRGBColorSpace;
    imagery.anisotropy = this.renderer.capabilities.getMaxAnisotropy();

    // Classic cartographic light from the north-west, 45° up.
    const sun = new THREE.Vector3(-1, Math.SQRT2, -1).normalize();
    this.material = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: {
        imagery: { value: imagery },
        overlay: { value: this.overlayTex },
        sunDir: { value: sun },
        photoDim: { value: 0.0 },
      },
    });
    this.scene.add(new THREE.Mesh(geom, this.material));

    this.marker = new CSS2DObject(Object.assign(document.createElement("div"), { className: "pick-marker" }));
    this.marker.visible = false;
    this.scene.add(this.marker);

    const { minE, maxE, minN, maxN } = t.meta;
    for (const s of t.meta.stations) {
      if (s.e < minE || s.e > maxE || s.n < minN || s.n > maxN) continue; // outside the map
      const el = document.createElement("div");
      el.className = "station-label";
      el.textContent = `${s.label} ${s.elevation.toFixed(0)} m`;
      const obj = new CSS2DObject(el);
      obj.position.copy(this.worldAt(s.e, s.n));
      obj.center.set(0, 1);
      this.scene.add(obj);
    }

    this.bindPicking();
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.loop();
  }

  /** World position on the surface for LV95 coordinates. */
  worldAt(e: number, n: number): THREE.Vector3 {
    const { minE, maxN, resolution: res, width: w, height: h, minElevation } = this.t.meta;
    const x = Math.min(w - 1, Math.max(0, Math.floor((e - minE) / res)));
    const y = Math.min(h - 1, Math.max(0, Math.floor((maxN - n) / res)));
    const z = this.t.dem[y * w + x];
    return new THREE.Vector3(
      (x + 0.5) * res - (w * res) / 2,
      (z - minElevation) * VERTICAL_EXAGGERATION,
      (y + 0.5) * res - (h * res) / 2,
    );
  }

  setOverlayUpdated(dimPhoto: boolean): void {
    this.overlayTex.needsUpdate = true;
    this.material.uniforms.photoDim.value = dimPhoto ? 0.55 : 0.0;
    this.needsRender = true;
  }

  showMarker(p: PickedCell | null): void {
    if (!p) {
      this.marker.visible = false;
    } else {
      const { width: w, height: h, resolution: res, minElevation } = this.t.meta;
      this.marker.position.set(
        (p.x + 0.5) * res - (w * res) / 2,
        (this.t.dem[p.cell] - minElevation) * VERTICAL_EXAGGERATION,
        (p.y + 0.5) * res - (h * res) / 2,
      );
      this.marker.visible = true;
    }
    this.needsRender = true;
  }

  private heightAt(wx: number, wz: number): number | null {
    const { width: w, height: h, resolution: res, minElevation } = this.t.meta;
    const fx = (wx + (w * res) / 2) / res - 0.5;
    const fy = (wz + (h * res) / 2) / res - 0.5;
    if (fx < 0 || fy < 0 || fx > w - 1 || fy > h - 1) return null;
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const tx = fx - x0, ty = fy - y0;
    const z = (x: number, y: number) => this.t.dem[y * w + x];
    const v = (z(x0, y0) * (1 - tx) + z(x1, y0) * tx) * (1 - ty) + (z(x0, y1) * (1 - tx) + z(x1, y1) * tx) * ty;
    return (v - minElevation) * VERTICAL_EXAGGERATION;
  }

  /** March along the view ray until it goes below the terrain, then refine by bisection. */
  private pickRay(ndcX: number, ndcY: number): PickedCell | null {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const { origin, direction } = ray.ray;
    const step = this.t.meta.resolution * 0.5;
    let prev = 0;
    for (let d = step; d < 60000; d += step) {
      const px = origin.x + direction.x * d;
      const pz = origin.z + direction.z * d;
      const ground = this.heightAt(px, pz);
      if (ground !== null && origin.y + direction.y * d <= ground) {
        let lo = prev, hi = d;
        for (let it = 0; it < 12; it++) {
          const mid = (lo + hi) / 2;
          const g = this.heightAt(origin.x + direction.x * mid, origin.z + direction.z * mid);
          if (g !== null && origin.y + direction.y * mid <= g) hi = mid;
          else lo = mid;
        }
        const { width: w, height: h, resolution: res } = this.t.meta;
        const x = Math.floor((origin.x + direction.x * hi + (w * res) / 2) / res);
        const y = Math.floor((origin.z + direction.z * hi + (h * res) / 2) / res);
        if (x < 0 || y < 0 || x >= w || y >= h) return null;
        return { x, y, cell: y * w + x };
      }
      prev = d;
    }
    return null;
  }

  private bindPicking(): void {
    const el = this.renderer.domElement;
    let down: { x: number; y: number } | null = null;
    el.addEventListener("pointerdown", (e) => (down = { x: e.clientX, y: e.clientY }));
    el.addEventListener("pointerup", (e) => {
      // Ignore drags: only a click (little movement) selects a point.
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      const r = el.getBoundingClientRect();
      const hit = this.pickRay(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      if (hit) this.onPick(hit);
    });
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.container;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / Math.max(h, 1);
    this.camera.updateProjectionMatrix();
    this.needsRender = true;
  }

  private loop = (): void => {
    requestAnimationFrame(this.loop);
    this.controls.update();
    if (!this.needsRender) return;
    this.needsRender = false;
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
  };
}
