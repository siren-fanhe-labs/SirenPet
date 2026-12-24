// QpetDemo/motion.js 的 SDP1 本地骨骼播放逻辑。只由 pet-core 的单一帧循环驱动。
import * as T from './vendor/three/three.module.min.js';
import { createDizziness, radiansPerPixel } from './qpet-interaction/dizziness.js';
import { createDizzyPopup } from './qpet-interaction/feedback.js';
import { createActivity } from './qpet-interaction/activity.js';
import { createEntrance } from './qpet-interaction/entrance.js';
import { headOval } from './petting.js';

const text = new TextDecoder();
const types = { 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const widths = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

// 只读取 siren02 内嵌的单缓冲 GLB，贴图来自 bufferView，不请求外部 URI。
async function readModel(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = 20 + view.getUint32(12, true);
  if (view.getUint32(0) !== 0x676c5446 || view.getUint32(end + 4) !== 0x42494e00) {
    throw Error('无效的 GLB');
  }
  const gltf = JSON.parse(text.decode(bytes.subarray(20, end)));
  const bin = bytes.subarray(end + 8);
  function slice(index) {
    const v = gltf.bufferViews[index];
    const start = v.byteOffset || 0;
    if (v.buffer || v.byteStride || start + v.byteLength > bin.length) throw Error('不支持的 GLB 数据布局');
    return bin.subarray(start, start + v.byteLength);
  }
  function attribute(index) {
    const a = gltf.accessors[index];
    const size = widths[a.type];
    const data = slice(a.bufferView);
    const ArrayType = types[a.componentType];
    const offset = a.byteOffset || 0;
    if (offset + a.count * size * ArrayType.BYTES_PER_ELEMENT > data.length) throw Error('GLB 数据不完整');
    return new T.BufferAttribute(new ArrayType(data.buffer, data.byteOffset + offset, a.count * size), size);
  }

  const materials = await Promise.all(gltf.materials.map(async (mat) => {
    const tex = gltf.textures[mat.pbrMetallicRoughness.baseColorTexture.index];
    const image = gltf.images[tex.source];
    const bitmap = await createImageBitmap(new Blob([slice(image.bufferView)], { type: image.mimeType }));
    const map = new T.Texture(bitmap);
    map.flipY = false;
    map.colorSpace = T.SRGBColorSpace;
    map.wrapS = map.wrapT = T.RepeatWrapping;
    map.needsUpdate = true;
    // c513_02 全部材质为 KHR_materials_unlit，保留烘焙颜色。
    return new T.MeshBasicMaterial({ map });
  }));

  const root = new T.Group();
  const bones = new Map();
  const parts = [];
  const nodes = gltf.nodes.map((n) => {
    if (n.mesh === undefined) {
      const bone = new T.Bone();
      bone.name = n.name;
      if (n.translation) bone.position.fromArray(n.translation);
      if (n.rotation) bone.quaternion.fromArray(n.rotation);
      if (n.scale) bone.scale.fromArray(n.scale);
      bones.set(n.name, bone);
      return bone;
    }
    const p = gltf.meshes[n.mesh].primitives[0];
    const geo = new T.BufferGeometry();
    geo.setIndex(attribute(p.indices));
    for (const [key, name] of Object.entries({
      position: 'POSITION', normal: 'NORMAL', uv: 'TEXCOORD_0', skinIndex: 'JOINTS_0', skinWeight: 'WEIGHTS_0',
    })) geo.setAttribute(key, attribute(p.attributes[name]));
    const mesh = new T.SkinnedMesh(geo, materials[p.material]);
    mesh.name = n.name;
    mesh.frustumCulled = false;
    parts.push({ mesh, role: n.extras?.role });
    return mesh;
  });
  gltf.nodes.forEach((n, i) => {
    for (const child of n.children || []) nodes[i].add(nodes[child]);
    if (n.skin === undefined) return;
    const skin = gltf.skins[n.skin];
    const matrices = attribute(skin.inverseBindMatrices).array;
    const skeleton = new T.Skeleton(
      skin.joints.map((j) => nodes[j]),
      skin.joints.map((_, k) => new T.Matrix4().fromArray(matrices, k * 16)),
    );
    nodes[i].bind(skeleton, new T.Matrix4());
  });
  for (const i of gltf.scenes[gltf.scene || 0].nodes) root.add(nodes[i]);
  return { root, bones, parts };
}

function decode(name, clip, data, bones) {
  if (!clip.frames || !clip.fps || clip.humanoid) throw Error('动作格式不支持 ' + name);
  const view = new DataView(data.buffer, data.byteOffset + clip.off, clip.len);
  const times = Float32Array.from({ length: clip.frames }, (_, i) => i / clip.fps);
  const tracks = [];
  for (const [index, type, fixed, start] of clip.channels) {
    const bone = bones[index];
    const prop = ['position', 'quaternion', 'scale'][type];
    if (!bone || !prop) continue;
    const width = type === 1 ? 4 : 3;
    const values = new Float32Array(width * (fixed ? 1 : clip.frames));
    for (let i = 0; i < values.length; i++) {
      const v = view.getFloat32((start + i) * 4, true);
      if (!Number.isFinite(v)) throw Error('无效关键帧 ' + name);
      // SDP 局部坐标沿 X 反射到 glTF，旋转对应四元数 y、z 反号。
      const axis = i % width;
      values[i] = (type === 0 && axis === 0) || (type === 1 && (axis === 1 || axis === 2)) ? -v : v;
    }
    const Track = type === 1 ? T.QuaternionKeyframeTrack : T.VectorKeyframeTrack;
    tracks.push(new Track(bone.uuid + '.' + prop, fixed ? [0] : times, values));
  }
  if (!tracks.length) throw Error('未匹配骨骼 ' + name);
  return new T.AnimationClip(name, clip.duration, tracks);
}

export async function openPack(buffer) {
  const bytes = new Uint8Array(buffer);
  const header = new DataView(buffer);
  if (header.getUint32(0) !== 0x53445031) throw Error('无效的 SDP1 文件');
  const offset = 8 + header.getUint32(4, true);
  const meta = JSON.parse(text.decode(bytes.subarray(8, offset)));
  if (!meta.clips?.idle || meta.variant !== 'c513_02') throw Error('需要毛衣赛莲 siren02.sdp');
  const data = bytes.subarray(offset);
  const [start, length] = meta.glb;
  const { root, bones, parts } = await readModel(data.subarray(start, start + length));
  const targets = meta.bones.map((path) => bones.get(path.split('/').pop()));
  const mixer = new T.AnimationMixer(root);
  const actions = new Map();
  for (const [name, clip] of Object.entries(meta.clips)) {
    actions.set(name, mixer.clipAction(decode(name, clip, data, targets)));
  }

  const base = actions.has('talk_idle') ? 'talk_idle' : 'idle';
  let current, finished, holdLastFrame;
  function play(name, loop = false, hold = false, fade = 0) {
    const action = actions.get(name);
    if (!action) return false;
    finished = false;
    holdLastFrame = hold;
    const previous = fade > 0 && current !== name ? actions.get(current) : null;
    current = name;
    if (!previous) mixer.stopAllAction();
    const repeat = name === base || loop;
    action.reset().setLoop(repeat ? T.LoopRepeat : T.LoopOnce, repeat ? Infinity : 1);
    action.clampWhenFinished = !repeat;
    action.play();
    if (previous) action.crossFadeFrom(previous, fade, false);
    const hide = meta.clips[name].hide ?? meta.hide?.[name] ?? [];
    for (const { mesh, role } of parts) mesh.visible = !hide.includes(role) && !hide.includes(mesh.name);
    mixer.update(0);
    root.updateMatrixWorld(true);
    return true;
  }
  mixer.addEventListener('finished', event => {
    // 淡出的旧动作结束时不能提前结束摸头。
    if (event.action === actions.get(current)) finished = true;
  });
  // 保留原始 idle 的取景基准，避免更换待机动作影响角色大小。
  play('idle');
  const bounds = new T.Box3();
  for (const { mesh } of parts) if (mesh.visible) bounds.expandByObject(mesh, true);
  if (bounds.isEmpty()) throw Error('未找到可见模型');
  const size = bounds.getSize(new T.Vector3());
  const scale = 1 / Math.max(size.y, size.x * 1.25, 0.001);
  root.scale.setScalar(scale);
  root.position.copy(bounds.getCenter(new T.Vector3())).multiplyScalar(-scale);
  play(base);
  return {
    root, play, base, names: [...actions.keys()],
    get current() { return current; },
    get finished() { return finished; },
    update(dt) {
      mixer.update(dt);
      if (finished && !holdLastFrame) play(base);
    },
  };
}

export function createHeadTracker(root, camera) {
  const top = root.getObjectByName('Bip001 HeadNub');
  const head = root.getObjectByName('Bip001 Head');
  const left = root.getObjectByName('Bone_Eye_01');
  const right = root.getObjectByName('Bone_Eye_02');
  const chest = root.getObjectByName('Bone_chest_01');
  const v = new T.Vector3();
  return (width, height, landmarks = false) => {
    if (!top || !head) return null;
    function project(bone) {
      bone.getWorldPosition(v).project(camera);
      return { x: (1 + v.x) * width / 2, y: (1 - v.y) * height / 2 };
    }
    if (!landmarks) return headOval(project(top), project(head));
    const a = left && project(left), b = right && project(right);
    return {
      top: project(top), bottom: project(head), chest: chest && project(chest),
      eye: a && b && { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  };
}

export async function createQPet(canvas) {
  const response = await fetch('assets/model/siren02.sdp');
  if (!response.ok) throw Error('未找到 assets/model/siren02.sdp');
  const pack = await openPack(await response.arrayBuffer());
  const popup = createDizzyPopup(document.getElementById('dizzy-pop'));
  const dizziness = createDizziness(pack, (event, options) => {
    const row = event && window.pet.pickLine?.('dizziness', event);
    popup(event, event && !row ? { ...options, bubble: false } : options, row?.text);
    if (row && options.voice) window.pet.dizzyVoice?.play(row.id);
    if (!event && options?.cancel) window.pet.dizzyVoice?.stop();
  });
  const renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true });
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 50);
  camera.position.z = 8;
  // 模型独立转动，泡泡与水波留在场景坐标系中。
  const actor = new T.Group();
  scene.add(actor);
  actor.add(pack.root);
  actor.rotation.y = Math.PI;
  const entrance = createEntrance(scene, actor);
  const trackHead = createHeadTracker(pack.root, camera);
  const activity = createActivity(pack, actor.rotation, window.petHost, window.appConfig.qInteraction);
  function twirl(reveal = false) {
    activity.interrupt();
    if (pack.current !== pack.base) return;
    entrance.start(reveal);
  }
  function render(dt, blocked = true, hovered = false) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round((canvas.clientWidth || 320) * dpr);
    const h = Math.round((canvas.clientHeight || 360) * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      renderer.setSize(w, h, false);
      const half = Math.max(0.58, 0.46 * h / w);
      camera.top = half;
      camera.bottom = -half;
      camera.left = -half * w / h;
      camera.right = -camera.left;
      camera.updateProjectionMatrix();
    }
    if (entrance.active) {
      if (!document.hidden) entrance.update(dt);
    } else {
      activity.update(dt, blocked, hovered, window.pet.chatVisible?.() || window.pet.chatActive?.());
    }
    pack.update(dt);
    dizziness.update(dt);
    renderer.render(scene, camera);
  }
  render(0);
  return {
    pack, render, dizziness, activity, twirl, stopTwirl: entrance.stop,
    headArea: () => entrance.active ? null : trackHead(canvas.clientWidth, canvas.clientHeight),
    clickPoints: () => entrance.active || Math.cos(actor.rotation.y) >= 0
      ? null : trackHead(canvas.clientWidth, canvas.clientHeight, true),
    rotate(dx) { actor.rotation.y += dx * radiansPerPixel; },
    reset() {
      entrance.stop();
      activity.interrupt();
      activity.setTalking(false);
      dizziness.reset();
      actor.rotation.y = Math.PI;
      pack.play(pack.base);
    },
  };
}
