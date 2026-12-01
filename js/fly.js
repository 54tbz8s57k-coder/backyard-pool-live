// Free "walk/fly/swim" camera: drag to look, WASD/arrows to move, Q/E or PageUp/PageDown for up/down,
// Shift to go faster; on touch screens one finger looks and the on-screen pad moves.
import * as THREE from 'three';
export class FlyControls {
  constructor(camera, dom) {
    this.camera = camera; this.dom = dom; this.enabled = false;
    this.yaw = 0; this.pitch = 0; this.keys = new Set(); this.pad = { f: 0, r: 0, u: 0 };
    this.speed = 1.2;
    let last = null, pid = null;
    dom.addEventListener('pointerdown', (e) => { if (!this.enabled || pid !== null) return; pid = e.pointerId; last = [e.clientX, e.clientY]; dom.setPointerCapture(e.pointerId); });
    dom.addEventListener('pointermove', (e) => {
      if (!this.enabled || !last || e.pointerId !== pid) return;
      const k = 0.0042;
      this.yaw -= (e.clientX - last[0]) * k; this.pitch -= (e.clientY - last[1]) * k;
      this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch)); last = [e.clientX, e.clientY];
    });
    const up = (e) => { if (e.pointerId === pid) { last = null; pid = null; } };
    dom.addEventListener('pointerup', up); dom.addEventListener('pointercancel', up); dom.addEventListener('lostpointercapture', up);
    // wheel / trackpad: move immediately, no momentum (stops when the input stops)
    dom.addEventListener('wheel', (e) => {
      if (!this.enabled) return; e.preventDefault();
      const d = Math.max(-0.35, Math.min(0.35, -e.deltaY * 0.002));
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
      this.camera.position.addScaledVector(fwd, d); this.clamp();
    }, { passive: false });
    addEventListener('keydown', (e) => { if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return; this.keys.add(e.code); });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    const reset = () => { this.keys.clear(); this.pad.f = this.pad.r = this.pad.u = 0; };
    addEventListener('blur', reset);
    document.addEventListener('visibilitychange', reset);
    this.reset = reset;
  }
  syncFromCamera() {
    if (this.reset) this.reset();
    const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
    this.yaw = e.y; this.pitch = e.x;
  }
  update(dt) {
    if (!this.enabled) return;
    const k = this.keys, has = (...c) => c.some(x => k.has(x));
    let f = this.pad.f + (has('KeyW', 'ArrowUp') ? 1 : 0) - (has('KeyS', 'ArrowDown') ? 1 : 0);
    let r = this.pad.r + (has('KeyD', 'ArrowRight') ? 1 : 0) - (has('KeyA', 'ArrowLeft') ? 1 : 0);
    let u = this.pad.u + (has('KeyE', 'PageUp', 'Space') ? 1 : 0) - (has('KeyQ', 'PageDown', 'KeyC') ? 1 : 0);
    const sp = this.speed * (has('ShiftLeft', 'ShiftRight') ? 3 : 1) * dt;
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, 'YXZ'));
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
    this.camera.position.addScaledVector(fwd, f * sp).addScaledVector(right, r * sp).add(new THREE.Vector3(0, u * sp, 0));
    this.clamp();
  }
  clamp() {
    const p = this.camera.position;
    p.x = Math.max(-7.5, Math.min(6.5, p.x)); p.z = Math.max(-5, Math.min(5, p.z)); p.y = Math.max(-1.40, Math.min(9, p.y));
  }
}
